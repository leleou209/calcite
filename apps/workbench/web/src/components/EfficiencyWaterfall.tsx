/**
 * Wave 3 · W3-5 节点耗时瀑布图 & 缓存复用条。
 *
 * 两种形态：
 * - `compact`：Run HUD 紧凑 KPI 胶囊（零画布遮挡），点击切到 Inspector「效率」Tab；
 * - 完整：8 项 KPI 卡片 + 水平甘特条（按 [startedAt, finishedAt] 相对位置绘制）。
 *
 * Wave 4 · W4-6：每行可点击定位画布节点（`calcite:focus-node`），
 * 右上角「展开宽屏 ⤢」弹出完整 3 列甘特浮层，窄栏不再牺牲耗时/Token/费用元数据。
 */
import { useEffect, useState } from "react";
import { UiIcon } from "./icons.tsx";
import { NumberTicker } from "../ui-kit/index.ts";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import type { NodeTimingSpan, RunEfficiencyMetrics } from "../types.ts";
import {
  FOCUS_NODE_EVENT,
  buildEfficiencyKpis,
  focusNodeDetail,
  formatDurationMs,
  nextWaterfallExpand,
  spanBarGeometry,
  waterfallRowMeta,
  waterfallWindow,
  type WaterfallWindow,
} from "./wave3-ui-logic.ts";

export interface EfficiencyWaterfallProps {
  metrics: RunEfficiencyMetrics | null;
  compact?: boolean;
  onOpenTab?: () => void;
  /** W4-6：点击甘特行时把节点交回画布（事件兜底，App 无需改动用例）。 */
  onSelectNode?: (nodeUid: string) => void;
  /** 把底层 nodeUid 解析为用户可读的步骤中文名。 */
  resolveNodeName?: (nodeUid: string) => string;
}

function emitFocusNode(span: NodeTimingSpan, onSelectNode?: (nodeUid: string) => void): void {
  const detail = focusNodeDetail(span);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(FOCUS_NODE_EVENT, { detail }));
  }
  onSelectNode?.(detail.nodeUid);
}

function renderDurationValue(ms: number, duration = 650): ReactNode {
  if (!Number.isFinite(ms) || ms <= 0) {
    return (
      <NumberTicker
        value={0}
        suffix="ms"
        format={{ maximumFractionDigits: 0 }}
        duration={duration}
      />
    );
  }
  if (ms < 1000) {
    return (
      <NumberTicker
        value={Math.round(ms)}
        suffix="ms"
        format={{ maximumFractionDigits: 0 }}
        duration={duration}
      />
    );
  }
  if (ms < 60_000) {
    return (
      <NumberTicker
        value={ms / 1000}
        suffix="s"
        format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
        duration={duration}
      />
    );
  }
  return formatDurationMs(ms);
}

function renderEfficiencyKpiValue(
  key: string,
  metrics: RunEfficiencyMetrics,
  fallback: string,
): ReactNode {
  switch (key) {
    case "wall":
      return renderDurationValue(metrics.totalDurationMs, 700);
    case "critical":
      return renderDurationValue(metrics.criticalPathMs, 700);
    case "speedup":
      return (
        <NumberTicker
          value={metrics.parallelSpeedup}
          suffix="×"
          format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
          duration={700}
        />
      );
    case "overhead":
      return renderDurationValue(metrics.schedulerOverheadMs, 700);
    case "cache":
      return (
        <NumberTicker
          value={metrics.cacheHitNodes}
          format={{ maximumFractionDigits: 0 }}
          duration={600}
        />
      );
    case "saved":
      return (
        <NumberTicker
          value={metrics.savedUsdEstimate}
          prefix="$"
          format={{ minimumFractionDigits: 3, maximumFractionDigits: 3 }}
          duration={700}
        />
      );
    case "reject":
      return (
        <NumberTicker
          value={metrics.rejectRounds}
          format={{ maximumFractionDigits: 0 }}
          duration={600}
        />
      );
    case "cacheRate":
      return (
        <NumberTicker
          value={metrics.cacheReadRatio * 100}
          suffix="%"
          format={{ minimumFractionDigits: 1, maximumFractionDigits: 1 }}
          duration={700}
        />
      );
    default:
      return fallback;
  }
}

export function EfficiencyWaterfall(props: EfficiencyWaterfallProps) {
  const { metrics, compact = false } = props;
  const [expanded, setExpanded] = useState(false);

  // 宽屏浮层打开时锁住 Esc 关闭，避免与聚焦工作室的 Esc 冲突（工作室优先）。
  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  if (compact) {
    if (!metrics) return null;
    return (
      <button
        type="button"
        className="eff-capsule"
        data-testid="eff-capsule"
        onClick={() => props.onOpenTab?.()}
        title="查看执行效率 KPI 与耗时瀑布图"
      >
        <span className="eff-capsule-k">总耗时</span>
        <b>{renderDurationValue(metrics.totalDurationMs, 550)}</b>
        <span className="eff-capsule-sep" />
        <span className="eff-capsule-k">加速</span>
        <b>
          <NumberTicker
            value={metrics.parallelSpeedup}
            suffix="×"
            format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
            duration={550}
          />
        </b>
        <span className="eff-capsule-sep" />
        <span className="eff-capsule-k">缓存</span>
        <b>
          <NumberTicker
            value={metrics.cacheHitNodes}
            format={{ maximumFractionDigits: 0 }}
            duration={500}
          />
        </b>
        <span className="eff-capsule-sep" />
        <span className="eff-capsule-k">省</span>
        <b>
          <NumberTicker
            value={metrics.savedUsdEstimate}
            prefix="$"
            format={{ minimumFractionDigits: 3, maximumFractionDigits: 3 }}
            duration={550}
          />
        </b>
        <span className="eff-capsule-more" aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>效率 <UiIcon name="chevron-right" size={10} /></span>
      </button>
    );
  }

  if (!metrics) {
    return (
      <section className="efficiency-panel empty" data-testid="eff-waterfall">
        <span className="eyebrow">RUN EFFICIENCY</span>
        <p className="hint">运行结束后自动加载 `run.metrics`：总墙钟、关键路径、并行加速比与耗时瀑布。</p>
      </section>
    );
  }

  const spans = metrics.spans.slice().sort((a, b) => a.startedAt - b.startedAt || a.nodeUid.localeCompare(b.nodeUid));
  const timeWindow = waterfallWindow(metrics.spans);

  // 宽屏浮层通过 portal 挂到 body：Inspector 的 clip-path/overflow 不会裁掉它。
  const wideOverlay: ReactNode = expanded && typeof document !== "undefined"
    ? (createPortal(
      <div className="eff-expand-overlay" role="dialog" aria-label="宽屏执行效率瀑布">
        <div className="eff-expand-card">
          <header className="eff-expand-head">
            <div>
              <h3>宽屏耗时明细 · 共 {spans.length} 次执行</h3>
            </div>
            <button type="button" className="btn small" onClick={() => setExpanded(false)}>
              <UiIcon name="minimize" size={11} /> 收起
            </button>
          </header>
          <WaterfallBody
            metrics={metrics}
            spans={spans}
            window={timeWindow}
            expandedMode
            resolveNodeName={props.resolveNodeName}
            onActivate={(span) => {
              emitFocusNode(span, props.onSelectNode);
              setExpanded(false);
            }}
          />
        </div>
      </div>,
      document.body,
    ) as unknown as ReactNode)
    : null;

  return (
    <section className={`efficiency-panel ${expanded ? "expanded" : ""}`} data-testid="eff-waterfall" aria-label="执行效率瀑布">
      <header className="eff-head">
        <span className="eyebrow">耗时与费用明细</span>
        <span className="subtle">
          已执行 {metrics.totalNodesExecuted} 个步骤 · 共 {spans.length} 轮
        </span>
        <button
          type="button"
          className="eff-expand-btn"
          data-testid="eff-expand-btn"
          aria-pressed={expanded}
          onClick={() => setExpanded(nextWaterfallExpand(expanded))}
          title={expanded ? "收起宽屏（Esc）" : "展开宽屏查看完整耗时 / Token / 费用"}
        >
          {expanded ? <><UiIcon name="minimize" size={10} /> 收起宽屏</> : <><UiIcon name="maximize" size={10} /> 展开宽屏</>}
        </button>
      </header>

      <WaterfallBody
        metrics={metrics}
        spans={spans}
        window={timeWindow}
        resolveNodeName={props.resolveNodeName}
        onActivate={(span) => emitFocusNode(span, props.onSelectNode)}
      />

      {wideOverlay}
    </section>
  );
}

function WaterfallBody(props: {
  metrics: RunEfficiencyMetrics;
  spans: NodeTimingSpan[];
  window: WaterfallWindow;
  expandedMode?: boolean;
  resolveNodeName?: (nodeUid: string) => string;
  onActivate: (span: NodeTimingSpan) => void;
}) {
  const { metrics, spans, window } = props;
  const kpis = buildEfficiencyKpis(metrics);
  return (
    <>
      <div className="eff-kpi-grid">
        {kpis.map((kpi) => (
          <div key={kpi.key} className={`eff-kpi ${kpi.key}`} title={kpi.hint}>
            <span>{kpi.label}</span>
            <b>{renderEfficiencyKpiValue(kpi.key, metrics, kpi.value)}</b>
          </div>
        ))}
      </div>

      <div className="eff-legend">
        {(["done", "cached", "failed", "skipped"] as const).map((status) => (
          <span key={status} className={`eff-legend-item ${status}`}>
            <i /> {statusLabel(status)}
          </span>
        ))}
        <span className="eff-window mono">{formatDurationMs(window.totalMs)}</span>
      </div>

      <div className={`eff-waterfall ${props.expandedMode ? "wide" : ""}`} role="list">
        {spans.length === 0 && <p className="hint">本次运行没有可绘制的节点耗时区间。</p>}
        {spans.map((span) => (
          <WaterfallRow
            key={`${span.nodeUid}#${span.entry}-${span.startedAt}`}
            span={span}
            window={window}
            resolveNodeName={props.resolveNodeName}
            onActivate={props.onActivate}
          />
        ))}
      </div>
    </>
  );
}

function WaterfallRow(props: {
  span: NodeTimingSpan;
  window: WaterfallWindow;
  resolveNodeName?: (nodeUid: string) => string;
  onActivate: (span: NodeTimingSpan) => void;
}) {
  const { span } = props;
  const nodeName = props.resolveNodeName ? props.resolveNodeName(span.nodeUid) : span.nodeUid;
  const geometry = spanBarGeometry(props.window, span);
  const status = barStatus(span);
  const meta = waterfallRowMeta(span);
  return (
    <div
      className={`eff-row ${status}`}
      role="button"
      tabIndex={0}
      title={rowTitle(span)}
      aria-label={`${nodeName} 第 ${span.entry} 轮 · ${meta.duration} · 点击定位画布节点`}
      onClick={() => props.onActivate(span)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          props.onActivate(span);
        }
      }}
    >
      <div className="eff-row-label">
        <b title={span.nodeUid}>{nodeName}</b>
        <span>第 {span.entry} 轮 · {meta.duration}</span>
      </div>
      <div className="eff-track">
        <div
          className={`eff-bar ${status} ${span.kind}`}
          style={{ left: `${geometry.leftPct}%`, width: `${geometry.widthPct}%` }}
        >
          {geometry.widthPct >= 18 && <span>{meta.duration}</span>}
        </div>
      </div>
      <div className="eff-row-meta mono">
        <span>{meta.duration}</span>
        <span>{meta.status}</span>
        <span>{meta.tokens}</span>
        <span>{meta.cost}</span>
      </div>
    </div>
  );
}

function barStatus(span: NodeTimingSpan): "done" | "cached" | "failed" | "skipped" {
  if (span.status === "cached") return "cached";
  if (span.status === "failed" || span.status === "aborted") return "failed";
  if (span.status === "skipped") return "skipped";
  return "done";
}

function statusLabel(status: "done" | "cached" | "failed" | "skipped"): string {
  if (status === "done") return "完成";
  if (status === "cached") return "缓存复用";
  if (status === "failed") return "失败";
  return "跳过";
}

function rowTitle(span: NodeTimingSpan): string {
  return [
    `${span.nodeUid} #${span.entry}`,
    `类型 ${span.kind}`,
    `耗时 ${span.durationMs}ms`,
    `输入 ${span.tokensIn} tok / 输出 ${span.tokensOut} tok / 缓存读 ${span.cacheReadTokens}`,
    `费用 $${span.costUsd.toFixed(4)}`,
    "点击定位画布节点",
  ].join("\n");
}
