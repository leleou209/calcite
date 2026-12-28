/**
 * U02 · GlobalBottomDock Host (`D-27` / `AG-12`).
 *
 * Persistent 28px collapsed status strip anchored at the bottom of the
 * workbench shell. Never hidden or unmounted by active tab route.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import "../styles/global-bottom-dock.css";
import { IconChevron, UiIcon } from "../components/icons.tsx";
import { pickLocale, useLocale } from "../lib/i18n.ts";
import { StatusBadge } from "../ui-kit/index.ts";
import {
  formatBottomDockCount,
  type GlobalBottomDockScope,
} from "./bottom-dock-registry.ts";

export interface BottomDockHostProps {
  expanded: boolean;
  onToggleExpanded: () => void;
  scope: GlobalBottomDockScope;
  onJumpToScopeGraph?: (graphId: string) => void;
  runningCount: number;
  pendingCount: number;
  connected: boolean;
  reconnecting?: boolean;
  lastKnownRunningCount?: number | null;
  lastKnownPendingCount?: number | null;
  statusKey?: string;
  statusSummary?: string;
  desktopEmergencyStopped?: boolean;
  desktopControlEnabled?: boolean;
  onOpenRunning?: () => void;
  onOpenApprovals?: () => void;
  onOpenDesktop?: () => void;
  resizing?: boolean;
  expandedHeight?: number;
  testId?: string;
  expandedContent?: ReactNode;
  isCanvasRoute?: boolean;
  activeRunStatus?: string | null;
  onQuickRun?: () => void;
  onResumeRun?: () => void;
  onStopRun?: () => void;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof document !== "undefined" && document.documentElement.getAttribute("data-fx-motion") === "reduced") {
    return true;
  }
  return Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
}

const COLLAPSE_ANIMATION_MS = 250;

export function BottomDockHost(props: BottomDockHostProps) {
  const [locale] = useLocale();
  const L = (zh: string, en: string): string => pickLocale(locale, zh, en);
  const [closing, setClosing] = useState(false);
  const prevExpandedRef = useRef(props.expanded);

  useEffect(() => {
    const wasExpanded = prevExpandedRef.current;
    prevExpandedRef.current = props.expanded;
    if (props.expanded) {
      setClosing(false);
      return;
    }
    if (wasExpanded && !props.expanded) {
      if (prefersReducedMotion()) {
        setClosing(false);
        return;
      }
      setClosing(true);
      const timer = window.setTimeout(() => setClosing(false), COLLAPSE_ANIMATION_MS);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [props.expanded]);

  const runningBadge = formatBottomDockCount({
    count: props.runningCount,
    connected: props.connected,
    reconnecting: props.reconnecting,
    lastKnownCount: props.lastKnownRunningCount ?? null,
  });
  const pendingBadge = formatBottomDockCount({
    count: props.pendingCount,
    connected: props.connected,
    reconnecting: props.reconnecting,
    lastKnownCount: props.lastKnownPendingCount ?? null,
  });

  const canJump = Boolean(props.scope.effectiveGraphId && props.onJumpToScopeGraph);
  const showJumpCue = Boolean(!props.isCanvasRoute && props.scope.effectiveGraphId);
  const normalizedRunStatus = (props.activeRunStatus ?? "").trim().toLowerCase();
  const isRunActive = normalizedRunStatus === "running" || normalizedRunStatus === "waiting";
  const isRunPaused = normalizedRunStatus === "paused";
  const scopeTitle = showJumpCue
    ? L(`点击回到「${props.scope.scopeLabelZh}」画布`, `Jump to ${props.scope.scopeLabelEn} canvas`)
    : canJump
      ? L(`点击打开「${props.scope.scopeLabelZh}」画布`, `Click to open "${props.scope.scopeLabelEn}" canvas`)
      : L("当前底部控制台作用域", "Active bottom dock scope");

  const dockHeight = props.expanded ? (props.expandedHeight ?? 266) : 28;
  const showDrawer = Boolean((props.expanded || closing) && props.expandedContent);

  return (
    <div
      className={`global-bottom-dock${props.expanded ? " is-expanded" : ""}${closing ? " is-closing" : ""}${props.resizing ? " is-resizing" : ""}`}
      data-testid={props.testId ?? "global-bottom-dock"}
      style={{ height: dockHeight }}
    >
      {!props.expanded && (
        <div
          className={`global-bottom-dock-strip${closing ? " is-entering" : ""}`}
          data-testid="bottom-dock-collapsed-strip"
          role="region"
          aria-label={L("全局运行与审批状态栏", "Global Run & Approval Status Bar")}
        >
          <div className="global-bottom-dock-strip-left">
            <button
              type="button"
              className="global-bottom-dock-toggle"
              data-testid="bottom-dock-toggle-btn"
              aria-expanded={false}
              aria-label={L("展开底部控制台 (Ctrl+J)", "Expand Bottom Dock (Ctrl+J)")}
              title={L("展开底部控制台 (Ctrl+J)", "Expand Bottom Dock (Ctrl+J)")}
              onClick={props.onToggleExpanded}
            >
              <IconChevron size={12} />
            </button>
            <button
              type="button"
              className={`global-bottom-dock-scope-pill${props.scope.mode === "pinned-graph" ? " is-pinned" : ""}`}
              data-testid="bottom-dock-scope-pill"
              title={scopeTitle}
              onClick={() => {
                if (props.scope.effectiveGraphId && props.onJumpToScopeGraph) {
                  props.onJumpToScopeGraph(props.scope.effectiveGraphId);
                } else {
                  props.onToggleExpanded();
                }
              }}
            >
              {props.scope.mode === "pinned-graph" && (
                <UiIcon name="pin" size={10} className="dock-scope-pin-icon" />
              )}
              <i className={`status-dot ${props.statusKey ?? "idle"}`} aria-hidden="true" />
              {props.scope.projectName && (
                <>
                  <span className="dock-scope-project">{props.scope.projectName}</span>
                  <span className="dock-scope-sep" aria-hidden="true">/</span>
                </>
              )}
              <span className="dock-scope-pipeline">
                {props.scope.pipelineName || L("全部产线", "All Pipelines")}
              </span>
              {props.scope.branchName && props.scope.branchName !== "main" && (
                <span className="dock-scope-branch">@{props.scope.branchName}</span>
              )}
              {props.scope.chamberLabel && (
                <>
                  <span className="dock-scope-sep" aria-hidden="true">/</span>
                  <span className="dock-scope-chamber">{props.scope.chamberLabel}</span>
                </>
              )}
              {showJumpCue && (
                <UiIcon name="external-link" size={10} className="dock-scope-jump-icon" />
              )}
            </button>
            {props.statusSummary && (
              <span className="global-bottom-dock-summary">{props.statusSummary}</span>
            )}
            {props.scope.effectiveGraphId && (
              isRunActive && props.onStopRun ? (
                <button
                  type="button"
                  className="dock-quick-run-btn is-danger"
                  data-testid="bottom-dock-stop-btn"
                  aria-label={L(`停止产线：${props.scope.scopeLabelZh}`, `Stop pipeline: ${props.scope.scopeLabelEn}`)}
                  title={L(`停止产线：${props.scope.scopeLabelZh}`, `Stop pipeline: ${props.scope.scopeLabelEn}`)}
                  onClick={props.onStopRun}
                >
                  <UiIcon name="stop" size={9} />
                  <span className="dock-quick-run-label">{L("停止", "Stop")}</span>
                </button>
              ) : isRunPaused && props.onResumeRun ? (
                <button
                  type="button"
                  className="dock-quick-run-btn is-accent"
                  data-testid="bottom-dock-resume-btn"
                  aria-label={L(`继续运行：${props.scope.scopeLabelZh}`, `Resume pipeline: ${props.scope.scopeLabelEn}`)}
                  title={L(`继续运行：${props.scope.scopeLabelZh}`, `Resume pipeline: ${props.scope.scopeLabelEn}`)}
                  onClick={props.onResumeRun}
                >
                  <UiIcon name="play" size={9} />
                  <span className="dock-quick-run-label">{L("继续", "Resume")}</span>
                </button>
              ) : !isRunActive && !isRunPaused && props.onQuickRun ? (
                <button
                  type="button"
                  className="dock-quick-run-btn"
                  data-testid="bottom-dock-run-btn"
                  aria-label={L(`运行产线：${props.scope.scopeLabelZh}`, `Run pipeline: ${props.scope.scopeLabelEn}`)}
                  title={L(`运行产线：${props.scope.scopeLabelZh}`, `Run pipeline: ${props.scope.scopeLabelEn}`)}
                  onClick={props.onQuickRun}
                >
                  <UiIcon name="play" size={9} />
                  <span className="dock-quick-run-label">{L("运行", "Run")}</span>
                </button>
              ) : null
            )}
          </div>

          <div className="global-bottom-dock-strip-right">
            {(runningBadge.stale || (runningBadge.numericValue ?? 0) > 0) && (
              <button
                type="button"
                className={`global-bottom-dock-metric-btn${runningBadge.stale ? " is-stale" : " is-running"}`}
                data-testid="bottom-dock-running-pill"
                onClick={props.onOpenRunning ?? props.onToggleExpanded}
              >
                <StatusBadge
                  dot
                  live={!runningBadge.stale}
                  tone={runningBadge.stale ? "neutral" : "info"}
                  size="sm"
                >
                  {L(`运行中 ${runningBadge.label}`, `Running ${runningBadge.label}`)}
                </StatusBadge>
              </button>
            )}
            <button
              type="button"
              className={`global-bottom-dock-metric-btn${pendingBadge.stale ? " is-stale" : (pendingBadge.numericValue ?? 0) > 0 ? " is-warn" : ""}`}
              data-testid="bottom-dock-pending-pill"
              onClick={props.onOpenApprovals ?? props.onToggleExpanded}
            >
              <StatusBadge
                dot={!pendingBadge.stale && (pendingBadge.numericValue ?? 0) > 0}
                live={false}
                tone={pendingBadge.stale ? "neutral" : (pendingBadge.numericValue ?? 0) > 0 ? "warning" : "neutral"}
                size="sm"
              >
                {pendingBadge.stale
                  ? L(`待审批 ${pendingBadge.label}`, `Pending ${pendingBadge.label}`)
                  : (pendingBadge.numericValue ?? 0) > 0
                    ? L(`待审批 ${pendingBadge.label}`, `Pending ${pendingBadge.label}`)
                    : L("无待处理", "No Pending")}
              </StatusBadge>
            </button>
            {(props.desktopEmergencyStopped || props.desktopControlEnabled) && (
              <button
                type="button"
                className={`global-bottom-dock-metric-btn${props.desktopEmergencyStopped ? " is-warn" : ""}`}
                data-testid="bottom-dock-desktop-pill"
                onClick={props.onOpenDesktop}
              >
                <StatusBadge
                  dot
                  live={Boolean(props.desktopEmergencyStopped)}
                  tone={props.desktopEmergencyStopped ? "danger" : "success"}
                  size="sm"
                >
                  {props.desktopEmergencyStopped
                    ? L("急停中", "E-Stopped")
                    : L("操机就绪", "Desktop Armed")}
                </StatusBadge>
              </button>
            )}
            {(!props.connected || props.reconnecting) && (
              <span
                className="global-bottom-dock-metric-btn is-stale is-warn"
                data-testid="bottom-dock-conn-pill"
                role="status"
              >
                <StatusBadge
                  dot
                  live={Boolean(props.reconnecting)}
                  tone={props.reconnecting ? "warning" : "danger"}
                  size="sm"
                >
                  {props.reconnecting
                    ? L("重连中…", "Reconnecting…")
                    : L("未连接", "Disconnected")}
                </StatusBadge>
              </span>
            )}
            <kbd className="global-bottom-dock-kbd" aria-hidden="true">Ctrl+J</kbd>
          </div>
        </div>
      )}
      {showDrawer && (
        <div
          className={`global-bottom-dock-drawer${props.expanded ? " is-open" : " is-closing"}`}
          aria-hidden={!props.expanded}
        >
          {props.expandedContent}
        </div>
      )}
    </div>
  );
}
