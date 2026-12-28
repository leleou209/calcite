/**
 * Round 2 Feature B · Pipeline Execution Trace Drawer ("Dataflow X-Ray").
 * Zero new RPCs: reuses existing `archive.get_slots_batch` (via `loadSlotsBatch`) + `runView`
 * to display topological step-by-step status, pinned state, output previews, click-to-focus,
 * 1-click Copy, and Mock Pin.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type CSSProperties, type RefObject } from "react";
import { loadSlotsBatch } from "../../../api/client/helpers.ts";
import type { DaemonTransport } from "../../../api/transport.ts";
import { UiIcon } from "../../../components/icons.tsx";
import { pickLocale, type LocaleId } from "../../../lib/i18n.ts";
import type { RunView, SlotMeta, Topology } from "../../../types.ts";
import { buildPipelineTraceSteps, type PipelineTraceStep } from "./canvas-debug-logic.ts";
import { computeOverlappingRightDrawerWidth, type RectLike } from "../../../features/workbench-dock/round5-ux-helpers.ts";

export { computeOverlappingRightDrawerWidth, type RectLike };

type TraceFilter = "all" | "output" | "pinned" | "failed";

function resolveSettledRightDrawerRect(el: HTMLElement): RectLike {
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return rect;
  const parent = el.offsetParent as HTMLElement | null;
  if (parent && !el.classList.contains("is-push-dock")) {
    const pr = parent.getBoundingClientRect();
    if (pr.width > 0 && pr.height > 0) {
      return {
        left: pr.right - rect.width,
        right: pr.right,
        top: pr.top,
        bottom: pr.bottom,
        width: rect.width,
        height: rect.height,
      };
    }
  }
  return rect;
}

/** 实时跟踪真正与当前画布容器重叠的右侧抽屉（Inspector / AI Drawer）展开态与像素宽度，防止画布浮层被遮挡或误挤压。 */
export function useRightDrawerLayout(
  inspectorVisibleProp?: boolean,
  canvasElOverride?: HTMLElement | null,
): { open: boolean; width: number } {
  const [state, setState] = useState<{ open: boolean; width: number }>({
    open: false,
    width: 0,
  });

  useEffect(() => {
    if (typeof document === "undefined") return;
    const observedDrawers = new WeakSet<HTMLElement>();
    const observedContainers = new WeakSet<HTMLElement>();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure()) : null;
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(() => measure()) : null;
    const onTransitionEnd = () => measure();
    const attachedTransitionEls = new Set<HTMLElement>();

    const ensureObserved = (el: HTMLElement, isDrawer: boolean) => {
      const seen = isDrawer ? observedDrawers : observedContainers;
      if (seen.has(el)) return;
      seen.add(el);
      ro?.observe(el);
      if (isDrawer) {
        mo?.observe(el, { attributes: true, attributeFilter: ["class", "style"] });
        el.addEventListener("transitionend", onTransitionEnd);
        attachedTransitionEls.add(el);
      }
    };

    const measure = () => {
      const canvasEl = canvasElOverride ?? document.querySelector<HTMLElement>('[data-testid="flow-canvas"]');
      if (canvasEl) {
        ensureObserved(canvasEl, false);
        const wsBody = canvasEl.closest<HTMLElement>(".workspace-body");
        if (wsBody) ensureObserved(wsBody, false);
      }
      const drawers = document.querySelectorAll<HTMLElement>('[data-testid="right-drawer"], .right-drawer');
      const openRects: RectLike[] = [];
      for (const el of drawers) {
        ensureObserved(el, true);
        if (el.classList.contains("drawer-hidden") || !el.classList.contains("is-open")) continue;
        const settled = resolveSettledRightDrawerRect(el);
        if (settled.width > 0 && settled.height > 0) openRects.push(settled);
      }
      const canvasRect = canvasEl?.getBoundingClientRect() ?? null;
      let nextOpen: boolean;
      let nextWidth: number;
      if (canvasRect && canvasRect.width > 0 && canvasRect.height > 0) {
        nextWidth = computeOverlappingRightDrawerWidth(canvasRect, openRects);
        nextOpen = nextWidth > 0;
      } else {
        nextOpen = Boolean(inspectorVisibleProp) || openRects.length > 0;
        nextWidth = nextOpen ? Math.round(Math.max(0, ...openRects.map((r) => r.width)) || 360) : 0;
      }
      if (canvasEl) {
        if (nextOpen && nextWidth > 0) {
          canvasEl.dataset.paneDrawerOpen = "true";
          canvasEl.style.setProperty("--canvas-pane-drawer-w", `${nextWidth}px`);
        } else {
          delete canvasEl.dataset.paneDrawerOpen;
          canvasEl.style.removeProperty("--canvas-pane-drawer-w");
        }
      }
      setState((prev) => (prev.open === nextOpen && prev.width === nextWidth ? prev : { open: nextOpen, width: nextWidth }));
    };

    measure();
    const rafId = requestAnimationFrame(measure);
    const shell = document.querySelector<HTMLElement>(".app-main-shell");
    const shellMo = shell && typeof MutationObserver !== "undefined" ? new MutationObserver(measure) : null;
    shellMo?.observe(shell!, { childList: true });
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(rafId);
      ro?.disconnect();
      mo?.disconnect();
      shellMo?.disconnect();
      for (const el of attachedTransitionEls) el.removeEventListener("transitionend", onTransitionEnd);
      window.removeEventListener("resize", measure);
    };
  }, [canvasElOverride, inspectorVisibleProp]);

  return state;
}

/** 测量画布顶部已有横幅（flow-run-bar / timeline-scrubber / run-final-banner）实时底边，杜绝纵向重叠。 */
export function useTopBannerClearance(active: boolean, anchorRef: RefObject<HTMLElement | null>): number | null {
  const [topPx, setTopPx] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (!active || typeof document === "undefined") {
      setTopPx(null);
      return;
    }
    const selectors = '[data-testid="flow-run-bar"], [data-testid="timeline-scrubber"], [data-testid="run-final-banner"]';
    const measure = () => {
      const canvasRoot =
        anchorRef.current?.closest<HTMLElement>('[data-testid="flow-canvas"]') ??
        document.querySelector<HTMLElement>('[data-testid="flow-canvas"]');
      if (!canvasRoot) return;
      const canvasRect = canvasRoot.getBoundingClientRect();
      const scope = canvasRoot.closest<HTMLElement>(".canvas-column") ?? canvasRoot;
      let maxBottom = 0;
      for (const el of scope.querySelectorAll<HTMLElement>(selectors)) {
        const rect = el.getBoundingClientRect();
        if (rect.height <= 0 || rect.width <= 0) continue;
        const relBottom = Math.ceil(rect.bottom - canvasRect.top);
        if (relBottom > maxBottom) maxBottom = relBottom;
      }
      const computed = maxBottom > 0 ? maxBottom + 8 : 12;
      setTopPx((prev) => (prev === computed ? prev : computed));
    };

    measure();
    const rafId = requestAnimationFrame(measure);
    const scope = anchorRef.current?.closest<HTMLElement>(".canvas-column") ?? document.body;
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(measure) : null;
    mo?.observe(scope, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    for (const el of scope.querySelectorAll<HTMLElement>(selectors)) ro?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(rafId);
      mo?.disconnect();
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, anchorRef]);

  return topPx;
}

/** 实时测量左下角浮动控制坞栈（`canvas-floating-dock` + `canvas-filter-lens-bar` + `canvas-pipeline-progress`）顶边高度，确保 `canvas-power-toolbar` 永不遮挡滤镜条。 */
export function useBottomLeftClearance(anchorRef: RefObject<HTMLElement | null>): number | null {
  const [bottomPx, setBottomPx] = useState<number | null>(null);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    let observedStack: HTMLElement | null = null;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => measure()) : null;

    const measure = () => {
      const canvasRoot =
        anchorRef.current?.closest<HTMLElement>('[data-testid="flow-canvas"]') ??
        document.querySelector<HTMLElement>('[data-testid="flow-canvas"]');
      if (!canvasRoot) return;
      const stack = canvasRoot.querySelector<HTMLElement>(".wc-bottom-left-stack");
      if (stack && stack !== observedStack) {
        if (observedStack) ro?.unobserve(observedStack);
        observedStack = stack;
        ro?.observe(stack);
      }
      if (!stack) {
        setBottomPx((prev) => (prev === 54 ? prev : 54));
        return;
      }
      const canvasRect = canvasRoot.getBoundingClientRect();
      const stackRect = stack.getBoundingClientRect();
      if (canvasRect.height <= 0 || stackRect.height <= 0) return;
      const computed = Math.max(54, Math.ceil(canvasRect.bottom - stackRect.top) + 8);
      setBottomPx((prev) => (prev === computed ? prev : computed));
    };

    measure();
    const rafId = requestAnimationFrame(measure);
    const canvasRoot =
      anchorRef.current?.closest<HTMLElement>('[data-testid="flow-canvas"]') ??
      document.querySelector<HTMLElement>('[data-testid="flow-canvas"]');
    const mo = canvasRoot && typeof MutationObserver !== "undefined" ? new MutationObserver(measure) : null;
    if (canvasRoot) mo?.observe(canvasRoot, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(rafId);
      mo?.disconnect();
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [anchorRef]);

  return bottomPx;
}

export interface CanvasTraceDrawerProps {
  open: boolean;
  graphId: string;
  branchId?: string;
  topology: Topology;
  runView: RunView | null;
  breakpoints: ReadonlySet<string>;
  pausedNodeUid: string | null;
  locale: LocaleId;
  transport: DaemonTransport;
  refreshTick: number;
  shiftedForDrawer: boolean;
  drawerOffsetPx: number;
  hasEdgePeek: boolean;
  onFocusNode: (uid: string) => void;
  onSelectNode: (uid: string) => void;
  onOpenMockPin: (uid: string) => void;
  onToggleBreakpoint: (uid: string) => void;
  onNotify: (msg: string, tone?: "info" | "success" | "warn" | "error") => void;
  onClose: () => void;
}

function statusClassOf(status: string): string {
  if (status === "complete" || status === "completed" || status === "done") return "is-complete";
  if (status === "running" || status === "sustained") return "is-running";
  if (status === "failed" || status === "error") return "is-failed";
  if (status === "waiting" || status === "paused") return "is-waiting";
  return "is-idle";
}

function localizeStepStatus(status: string, locale: LocaleId): string {
  switch (status) {
    case "complete":
    case "completed":
    case "done":
      return pickLocale(locale, "已完成", "Done");
    case "running":
      return pickLocale(locale, "运行中", "Running");
    case "sustained":
      return pickLocale(locale, "驻留中", "Sustained");
    case "waiting":
      return pickLocale(locale, "等待中", "Waiting");
    case "paused":
      return pickLocale(locale, "已暂停", "Paused");
    case "failed":
    case "error":
      return pickLocale(locale, "失败", "Failed");
    case "skipped":
    case "bypass":
      return pickLocale(locale, "已跳过", "Skipped");
    case "pruned":
      return pickLocale(locale, "已剪枝", "Pruned");
    case "mute":
      return pickLocale(locale, "已静音", "Muted");
    default:
      return pickLocale(locale, "就绪", "Idle");
  }
}

export function CanvasTraceDrawer(props: CanvasTraceDrawerProps) {
  const {
    open,
    graphId,
    branchId,
    topology,
    runView,
    breakpoints,
    pausedNodeUid,
    locale,
    transport,
    refreshTick,
    shiftedForDrawer,
    drawerOffsetPx,
    hasEdgePeek,
    onFocusNode,
    onSelectNode,
    onOpenMockPin,
    onToggleBreakpoint,
    onNotify,
    onClose,
  } = props;
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);

  const [slotsByUid, setSlotsByUid] = useState<Record<string, SlotMeta>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState<TraceFilter>("all");
  const [expandedUids, setExpandedUids] = useState<Record<string, boolean>>({});

  const activeNodeUids = useMemo(
    () => Object.values(topology.nodes).filter((n) => n.lifecycle === "active").map((n) => n.uid),
    [topology.nodes],
  );
  const activeUidsKey = activeNodeUids.join("|");

  const fetchSlots = useCallback(async () => {
    if (!graphId || activeNodeUids.length === 0) {
      setSlotsByUid({});
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await loadSlotsBatch(
        <T,>(method: string, params?: unknown) => transport.rpc<T>(method, params),
        {
          graphId,
          ...(branchId ? { branchId } : {}),
          nodeUids: activeNodeUids,
        },
      );
      setSlotsByUid(res.slots ?? {});
    } catch (err) {
      setLoadError((err as Error).message || L("加载槽位轨迹失败", "Failed to load trace slots"));
    } finally {
      setLoading(false);
    }
  }, [activeNodeUids, branchId, graphId, transport]);

  useEffect(() => {
    if (!open) return;
    void fetchSlots();
  }, [open, fetchSlots, activeUidsKey, runView?.asOfSeq, runView?.status, refreshTick]);

  const steps = useMemo(
    () => buildPipelineTraceSteps(topology, runView, slotsByUid, breakpoints, pausedNodeUid),
    [breakpoints, pausedNodeUid, runView, slotsByUid, topology],
  );

  const counts = useMemo(() => {
    let done = 0;
    let output = 0;
    let pinned = 0;
    let failed = 0;
    for (const s of steps) {
      if (s.status === "complete" || s.status === "completed" || s.status === "done") done += 1;
      if (s.charCount > 0) output += 1;
      if (s.pinned) pinned += 1;
      if (s.status === "failed" || s.status === "error") failed += 1;
    }
    return { total: steps.length, done, output, pinned, failed };
  }, [steps]);

  const filteredSteps = useMemo(() => {
    if (filter === "output") return steps.filter((s) => s.charCount > 0);
    if (filter === "pinned") return steps.filter((s) => s.pinned);
    if (filter === "failed") return steps.filter((s) => s.status === "failed" || s.status === "error");
    return steps;
  }, [filter, steps]);

  if (!open) return null;

  const drawerStyle: CSSProperties =
    shiftedForDrawer && drawerOffsetPx > 0
      ? ({ "--right-drawer-w": `${drawerOffsetPx}px` } as CSSProperties)
      : {};

  const handleCopy = (step: PipelineTraceStep) => {
    if (!step.fullOutput) return;
    void navigator.clipboard
      ?.writeText(step.fullOutput)
      .then(() => onNotify(L(`已复制「${step.label}」输出内容`, `Copied output from "${step.label}"`), "info"))
      .catch((err) => {
        console.debug("[canvas-trace] clipboard copy failed:", err);
      });
  };

  return (
    <aside
      className={`canvas-trace-drawer${shiftedForDrawer ? " is-shifted-for-drawer" : ""}${hasEdgePeek ? " has-edge-peek" : ""}`}
      data-testid="canvas-trace-drawer"
      style={drawerStyle}
      aria-label={L("流水线执行轨迹", "Pipeline Execution Trace")}
    >
      <header className="canvas-trace-head">
        <div className="canvas-trace-title-row">
          <UiIcon name="activity" size={13} />
          <strong>{L("数据流轨迹", "Dataflow Trace")}</strong>
          <span className="ide-count-pill">
            {counts.done}/{counts.total}
          </span>
          {counts.pinned > 0 && (
            <span className="canvas-trace-pin-summary" title={L("已固定输出节点数", "Pinned output nodes")}>
              <UiIcon name="pin" size={10} /> {counts.pinned}
            </span>
          )}
        </div>
        <div className="canvas-trace-head-actions">
          <button
            type="button"
            className="icon-btn lite"
            data-testid="canvas-trace-refresh-btn"
            disabled={loading}
            title={L("刷新节点槽位输出", "Refresh node slot outputs")}
            aria-label={L("刷新轨迹", "Refresh trace")}
            onClick={() => void fetchSlots()}
          >
            <UiIcon name="refresh" size={12} />
          </button>
          <button
            type="button"
            className="icon-btn lite"
            data-testid="canvas-trace-close-btn"
            title={L("关闭轨迹面板", "Close trace drawer")}
            aria-label={L("关闭轨迹面板", "Close trace drawer")}
            onClick={onClose}
          >
            <UiIcon name="close" size={12} />
          </button>
        </div>
      </header>

      <div className="canvas-trace-filters" role="tablist" aria-label={L("筛选步骤", "Filter steps")}>
        {(
          [
            ["all", L(`全部 ${counts.total}`, `All ${counts.total}`)],
            ["output", L(`有产出 ${counts.output}`, `Output ${counts.output}`)],
            ["pinned", L(`已固定 ${counts.pinned}`, `Pinned ${counts.pinned}`)],
            ["failed", L(`异常 ${counts.failed}`, `Failed ${counts.failed}`)],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={filter === id}
            className={`canvas-trace-filter-chip${filter === id ? " is-active" : ""}`}
            data-testid={`canvas-trace-filter-${id}`}
            onClick={() => setFilter(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {loadError && <div className="canvas-trace-error">{loadError}</div>}

      <div className="canvas-trace-list">
        {filteredSteps.length === 0 ? (
          <div className="canvas-trace-empty">
            {loading
              ? L("正在拉取各节点输出槽位…", "Loading node slot outputs…")
              : L("当前筛选条件下暂无节点记录", "No matching pipeline steps yet")}
          </div>
        ) : (
          filteredSteps.map((step, idx) => {
            const expanded = Boolean(expandedUids[step.uid]);
            return (
              <div
                key={step.uid}
                className={`canvas-trace-step${step.isPausedAtBreakpoint ? " is-bp-paused" : ""}`}
                data-testid={`canvas-trace-step-${step.uid}`}
              >
                <div className="canvas-trace-step-head">
                  <button
                    type="button"
                    className="canvas-trace-step-title"
                    data-testid={`canvas-trace-focus-${step.uid}`}
                    title={L("点击定位并选中此节点", "Focus & select node on canvas")}
                    onClick={() => {
                      onSelectNode(step.uid);
                      onFocusNode(step.uid);
                    }}
                  >
                    <span className="canvas-trace-step-idx mono">#{idx + 1}</span>
                    <span className="canvas-trace-step-label">{step.label}</span>
                  </button>
                  <div className="canvas-trace-step-badges">
                    {step.pinned && (
                      <span
                        className="canvas-trace-pill is-pinned"
                        data-testid={`canvas-trace-pinned-${step.uid}`}
                        title={step.pinNote || L("已锁定模拟/固定输出", "Pinned output")}
                      >
                        <UiIcon name="pin" size={9} /> {L("固定", "Pinned")}
                      </span>
                    )}
                    {step.hasBreakpoint && (
                      <span
                        className={`canvas-trace-pill is-bp${step.isPausedAtBreakpoint ? " is-paused" : ""}`}
                        title={L("已设断点", "Breakpoint set")}
                      >
                        BP
                      </span>
                    )}
                    <span className={`canvas-trace-pill ${statusClassOf(step.status)}`}>
                      {localizeStepStatus(step.status, locale)}
                    </span>
                  </div>
                </div>

                {(step.durationMs !== undefined || step.estimatedTokens > 0 || step.entryCount > 0) && (
                  <div className="canvas-trace-step-meta mono">
                    {step.entryCount > 0 && <span>{L(`第 ${step.latestEntry ?? step.entryCount} 轮`, `Run #${step.latestEntry ?? step.entryCount}`)}</span>}
                    {step.durationMs !== undefined && <span>{step.durationMs}ms</span>}
                    {step.estimatedTokens > 0 && <span>~{step.estimatedTokens} tok</span>}
                  </div>
                )}

                <pre className="canvas-trace-preview mono">
                  {step.charCount > 0
                    ? expanded
                      ? step.fullOutput.slice(0, 2000)
                      : step.outputPreview
                    : L("暂无输出快照（运行此节点后可见）", "No output snapshot yet")}
                </pre>

                <div className="canvas-trace-step-actions">
                  {step.charCount > 220 && (
                    <button
                      type="button"
                      className="btn tiny"
                      onClick={() =>
                        setExpandedUids((prev) => ({ ...prev, [step.uid]: !prev[step.uid] }))
                      }
                    >
                      {expanded ? L("收起", "Less") : L("展开", "More")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid={`canvas-trace-copy-${step.uid}`}
                    disabled={step.charCount === 0}
                    onClick={() => handleCopy(step)}
                  >
                    <UiIcon name="copy" size={10} /> {L("复制", "Copy")}
                  </button>
                  <button
                    type="button"
                    className="btn tiny"
                    data-testid={`canvas-trace-pin-${step.uid}`}
                    onClick={() => onOpenMockPin(step.uid)}
                  >
                    <UiIcon name="pin" size={10} /> {step.pinned ? L("编辑固定", "Edit Pin") : L("Mock 固定", "Mock Pin")}
                  </button>
                  <button
                    type="button"
                    className={`btn tiny${step.hasBreakpoint ? " danger" : ""}`}
                    title={L("切换此节点运行断点", "Toggle breakpoint on node")}
                    onClick={() => onToggleBreakpoint(step.uid)}
                  >
                    <UiIcon name="stop" size={9} /> {step.hasBreakpoint ? L("消断点", "Clear BP") : L("断点", "BP")}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
