/**
 * @calcite/workbench —— 应用专员中控台顶部悬浮 HUD 与中央实时画面/批注舞台。
 */
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
  WheelEvent as ReactWheelEvent,
} from "react";
import type {
  AppSpecialistObserveResult,
  AppSpecialistProfile,
  AppSpecialistRuntimeSnapshot,
} from "@calcite/contract";
import { UiIcon } from "../../components/icons/index.tsx";
import type { CanvasAnnotation } from "../../components/app-specialist-annotations.ts";
import type { DragDraftBox, ModalKind, StageMode, TakeoverDragState } from "./types.ts";

export interface HubHudAndCanvasProps {
  L: (zh: string, en: string) => string;
  activeSnap: AppSpecialistRuntimeSnapshot | null;
  activeObs?: AppSpecialistObserveResult;
  activeDisplayName: string;
  activeBadge: { text: string; cls: string };
  loading: boolean;
  stageMode: StageMode;
  setStageMode: React.Dispatch<React.SetStateAction<StageMode>>;
  canvasTakeover: boolean;
  isAnnotating: boolean;
  annotations: CanvasAnnotation[];
  liveStream: boolean;
  setLiveStream: React.Dispatch<React.SetStateAction<boolean>>;
  observing: boolean;
  handleObserve: (silent?: boolean, fast?: boolean) => Promise<void>;
  isActiveStaged: boolean;
  stagedCount: number;
  vddReady: boolean;
  needsConfirmCount: number;
  activeQueueCount: number;
  setActiveModal: React.Dispatch<React.SetStateAction<ModalKind>>;
  surfaceRef: RefObject<HTMLDivElement>;
  surfaceStyle?: CSSProperties;
  setImgNatural: React.Dispatch<React.SetStateAction<{ w: number; h: number } | null>>;
  lastClickDot: { rx: number; ry: number; ts: number } | null;
  takeoverDrag: TakeoverDragState | null;
  dragDraft: DragDraftBox | null;
  hoveredAnnId: string | null;
  setHoveredAnnId: React.Dispatch<React.SetStateAction<string | null>>;
  editingAnnId: string | null;
  setEditingAnnId: React.Dispatch<React.SetStateAction<string | null>>;
  updateAnnotationNote: (id: string, note: string) => void;
  removeAnnotation: (id: string) => void;
  stagingBusy: boolean;
  handleStageWindow: () => Promise<void>;
  openOnboardingWizard: (existing?: AppSpecialistProfile | null) => void;
  handleSurfacePointerDown: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  handleSurfacePointerMove: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  handleSurfacePointerUp: (ev: ReactPointerEvent<HTMLDivElement>) => void;
  handleSurfaceContextMenu: (ev: ReactMouseEvent<HTMLDivElement>) => void;
  handleSurfaceWheel: (ev: ReactWheelEvent<HTMLDivElement>) => void;
  handleSurfaceKeyDown: (ev: ReactKeyboardEvent<HTMLDivElement>) => void;
}

export function HubHudAndCanvas(p: HubHudAndCanvasProps) {
  const { L, activeSnap, activeObs, activeDisplayName, activeBadge } = p;

  return (
    <>
      <div className="as-hud-tl">
        <div className="as-hud-pill">
          <button
            type="button"
            className="as-switcher-btn"
            data-testid="as-open-specialists-modal-btn"
            title={L("切换应用专员或新建专员", "Switch or create app specialist")}
            onClick={() => p.setActiveModal("specialists")}
          >
            <span className={`as-status-dot ${activeBadge.cls}`} />
            <span>{activeDisplayName}</span>
            {activeSnap?.stagedWindow ? (
              <span className="as-switcher-meta">
                {activeSnap.stagedWindow.onVirtualDisplay
                  ? L(
                      `副屏 ${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`,
                      `VDD ${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`,
                    )
                  : `${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`}
              </span>
            ) : activeObs?.windowTitle ? (
              <span className="as-switcher-meta">{activeObs.windowTitle}</span>
            ) : null}
            <UiIcon name="chevron-down" size={13} />
          </button>
        </div>

        {(activeObs?.summaryText || activeSnap?.lastStateSummary) && (
          <div className="as-hud-pill">
            <button
              type="button"
              className="as-hud-btn icon-only"
              data-testid="as-open-summary-modal-btn"
              title={L("查看后台感知摘要文本", "View background observation summary")}
              onClick={() => p.setActiveModal("summary")}
            >
              <UiIcon name="file-text" size={14} />
            </button>
          </div>
        )}
      </div>

      <div className="as-hud-tr">
        <div className="as-hud-pill" role="group" aria-label={L("画布交互模式", "Canvas Interaction Mode")}>
          <button
            type="button"
            className={`as-hud-btn ${p.stageMode === "watch" ? "is-active" : ""}`}
            data-testid="as-mode-watch-btn"
            title={L("观战只读：防误触保护，点击画面不透传", "Watch-only: clicks shielded")}
            onClick={() => p.setStageMode("watch")}
          >
            <UiIcon name="eye" size={13} />
            <span>{L("观战", "Watch")}</span>
          </button>
          <button
            type="button"
            className={`as-hud-btn ${p.stageMode === "annotate" ? "is-active-amber" : ""}`}
            data-testid="as-mode-annotate-btn"
            title={L("画面功能批注：点击标点或拖拽框选区域，随工单附带精确相对坐标", "Annotate: click to pin or drag to box regions for dispatch")}
            onClick={() => p.setStageMode((m) => (m === "annotate" ? "watch" : "annotate"))}
          >
            <UiIcon name="pen-tool" size={13} />
            <span>{L("批注", "Annotate")}</span>
            {p.annotations.length > 0 && <span className="as-badge-count tone-warn">{p.annotations.length}</span>}
          </button>
          <button
            type="button"
            className={`as-hud-btn ${p.canvasTakeover ? "is-active-accent" : ""}`}
            data-testid="as-takeover-toggle-btn"
            title={L("直接接管：点击/双击画面透传操控目标窗口，按 Esc 退出", "Take over: direct click/type passthrough (Esc to exit)")}
            onClick={() => p.setStageMode((m) => (m === "takeover" ? "watch" : "takeover"))}
          >
            <UiIcon name={p.canvasTakeover ? "unlock" : "lock"} size={13} />
            <span>{p.canvasTakeover ? L("接管中", "Takeover") : L("接管", "Control")}</span>
          </button>
        </div>

        <div className="as-hud-pill">
          <button
            type="button"
            className={`as-hud-btn ${p.liveStream ? "is-live" : ""}`}
            data-testid="as-live-stream-btn"
            title={p.liveStream ? L("停止后台实时画面流", "Stop live stream") : L("开启后台 WGC 实时画面流", "Start live background stream")}
            onClick={() => p.setLiveStream((v) => !v)}
          >
            <UiIcon name={p.liveStream ? "pause" : "play"} size={12} />
            <span>{p.liveStream ? L("实时中", "Live") : L("实时流", "Stream")}</span>
          </button>
          <button
            type="button"
            className="as-hud-btn icon-only"
            data-testid="as-observe-btn"
            disabled={p.observing || !activeSnap}
            title={p.observing ? L("探测中…", "Observing…") : L("刷新后台单帧现场", "Observe live snapshot")}
            onClick={() => void p.handleObserve()}
          >
            <UiIcon name="refresh" size={14} />
          </button>

          <span className="as-hud-divider" />

          <button
            type="button"
            className={`as-hud-btn icon-only ${p.isActiveStaged ? "is-active-accent" : ""}`}
            data-testid="as-open-stage-modal-btn"
            title={
              p.isActiveStaged
                ? L("当前应用已停泊在舞台（点击管理或拉回主屏）", "Active app staged (click to manage or return)")
                : L("虚拟副屏与舞台停泊控制", "Virtual Display & Stage Controls")
            }
            onClick={() => p.setActiveModal("stage")}
          >
            <UiIcon name="monitor" size={14} />
            {p.stagedCount > 0 ? (
              <span className="as-badge-count">{p.stagedCount}</span>
            ) : (
              <span className={`as-dot-indicator ${p.vddReady ? "" : "warn"}`} />
            )}
          </button>

          <button
            type="button"
            className="as-hud-btn icon-only"
            data-testid="as-open-tickets-modal-btn"
            title={L("工单队列、统计与安全裁决记录", "Tickets, Stats & Safety Verdicts")}
            onClick={() => p.setActiveModal("tickets")}
          >
            <UiIcon name="history" size={14} />
            {p.needsConfirmCount > 0 ? (
              <span className="as-badge-count tone-warn">{p.needsConfirmCount}</span>
            ) : p.activeQueueCount > 0 ? (
              <span className="as-badge-count">{p.activeQueueCount}</span>
            ) : null}
          </button>

          <button
            type="button"
            className="as-hud-btn icon-only"
            data-testid="as-open-policy-modal-btn"
            title={L("专员配置与自主安全守门策略", "Specialist Profile & Safety Policy")}
            onClick={() => p.setActiveModal("policy")}
          >
            <UiIcon name="sliders" size={14} />
          </button>
        </div>
      </div>

      <main className="as-stage-viewport" data-testid="as-main">
        <div className="as-stage-inner">
          {!activeSnap ? (
            <div className="as-empty-stage">
              <div className="as-empty-icon">
                <UiIcon name="robot" size={22} />
              </div>
              <div className="as-empty-title">{L("尚未选择应用专员", "No App Specialist Selected")}</div>
              <div className="as-empty-desc">
                {p.loading
                  ? L("正在加载独一应用专员列表…", "Loading app specialists…")
                  : L("点击左上角专员选择器，挑选或注册一位应用专员开始控屏。", "Open the top-left switcher to pick or register a specialist.")}
              </div>
              <button type="button" className="btn small primary" onClick={() => p.setActiveModal("specialists")}>
                <UiIcon name="plus" size={12} />
                <span>{L("打开专员目录", "Open Specialists")}</span>
              </button>
            </div>
          ) : activeObs?.imageDataUrl ? (
            <div
              ref={p.surfaceRef}
              tabIndex={p.canvasTakeover ? 0 : -1}
              className={`as-screen-surface mode-${p.stageMode}`}
              style={p.surfaceStyle}
              data-testid="as-interactive-canvas"
              title={
                p.canvasTakeover
                  ? L("接管中：左/右键、双击、拖拽、滚轮及聚焦按键均直传目标窗口（Esc 退出）", "Takeover active: click/right-click/drag/scroll/keys pass through (Esc to exit)")
                  : p.isAnnotating
                    ? L("批注中：单击标点、拖拽拉框，派发工单时自动附带相对坐标", "Annotate mode: click to pin or drag to draw a box")
                    : L("观战只读 · 防误触保护", "Watch-only · Clicks shielded")
              }
              onPointerDown={p.handleSurfacePointerDown}
              onPointerMove={p.handleSurfacePointerMove}
              onPointerUp={p.handleSurfacePointerUp}
              onContextMenu={p.handleSurfaceContextMenu}
              onWheel={p.handleSurfaceWheel}
              onKeyDown={p.handleSurfaceKeyDown}
            >
              <img
                className="as-observe-img"
                src={activeObs.imageDataUrl}
                alt={activeObs.windowTitle || activeDisplayName}
                draggable={false}
                onLoad={(ev) => {
                  const { naturalWidth, naturalHeight } = ev.currentTarget;
                  if (naturalWidth > 0 && naturalHeight > 0) {
                    p.setImgNatural((prev) =>
                      prev && prev.w === naturalWidth && prev.h === naturalHeight
                        ? prev
                        : { w: naturalWidth, h: naturalHeight },
                    );
                  }
                }}
              />

              <div className="as-screen-overlay-layer">
                {p.lastClickDot && Date.now() - p.lastClickDot.ts < 2600 && (
                  <span
                    className="as-click-dot"
                    style={{ left: `${p.lastClickDot.rx * 100}%`, top: `${p.lastClickDot.ry * 100}%` }}
                  />
                )}

                {p.takeoverDrag?.moved && (
                  <svg className="as-takeover-drag-svg" viewBox="0 0 100 100" preserveAspectRatio="none">
                    <line
                      x1={p.takeoverDrag.startRx * 100}
                      y1={p.takeoverDrag.startRy * 100}
                      x2={p.takeoverDrag.curRx * 100}
                      y2={p.takeoverDrag.curRy * 100}
                      stroke="var(--theme-accent, var(--blue))"
                      strokeWidth="0.6"
                      strokeDasharray="1.8 1.2"
                    />
                  </svg>
                )}

                {p.dragDraft && (
                  <div
                    className="as-ann-draft-box"
                    style={{
                      left: `${Math.min(p.dragDraft.startRx, p.dragDraft.curRx) * 100}%`,
                      top: `${Math.min(p.dragDraft.startRy, p.dragDraft.curRy) * 100}%`,
                      width: `${Math.abs(p.dragDraft.curRx - p.dragDraft.startRx) * 100}%`,
                      height: `${Math.abs(p.dragDraft.curRy - p.dragDraft.startRy) * 100}%`,
                    }}
                  />
                )}

                {p.annotations.map((ann, idx) => {
                  const highlighted = p.hoveredAnnId === ann.id || p.editingAnnId === ann.id;
                  const labelText = ann.note.trim() ? `#${idx + 1} ${ann.note.trim()}` : `#${idx + 1}`;
                  const editorLeft = `${Math.min(72, Math.max(4, ann.rx * 100))}%`;
                  const editorTop = `${Math.min(84, Math.max(6, (ann.kind === "box" ? (ann.y ?? ann.ry) + (ann.h ?? 0) : ann.ry) * 100 + 3))}%`;

                  const editor = p.editingAnnId === ann.id && (
                    <div
                      className="as-ann-inline-editor"
                      style={{ left: editorLeft, top: editorTop }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        autoFocus
                        value={ann.note}
                        placeholder={
                          ann.kind === "box"
                            ? L(`批注 #${idx + 1} 功能说明（如：输入框）`, `Note for #${idx + 1}...`)
                            : L(`标点 #${idx + 1} 说明（如：点这里）`, `Note for #${idx + 1}...`)
                        }
                        onChange={(e) => p.updateAnnotationNote(ann.id, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            e.preventDefault();
                            p.setEditingAnnId(null);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            p.setEditingAnnId(null);
                          }
                        }}
                      />
                      <button type="button" className="as-chip-x" title={L("完成", "Done")} onClick={() => p.setEditingAnnId(null)}>
                        <UiIcon name="check" size={12} />
                      </button>
                      <button
                        type="button"
                        className="as-chip-x"
                        title={L("删除此批注", "Remove")}
                        onClick={() => p.removeAnnotation(ann.id)}
                      >
                        <UiIcon name="trash" size={12} />
                      </button>
                    </div>
                  );

                  if (ann.kind === "box" && ann.x !== undefined && ann.y !== undefined && ann.w !== undefined && ann.h !== undefined) {
                    return (
                      <div key={ann.id}>
                        <div
                          className={`as-ann-box ${highlighted ? "is-highlighted" : ""}`}
                          style={{ left: `${ann.x * 100}%`, top: `${ann.y * 100}%`, width: `${ann.w * 100}%`, height: `${ann.h * 100}%` }}
                          onMouseEnter={() => p.setHoveredAnnId(ann.id)}
                          onMouseLeave={() => p.setHoveredAnnId(null)}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => { e.stopPropagation(); p.setEditingAnnId(ann.id); }}
                        >
                          <span className="as-ann-badge">{labelText}</span>
                        </div>
                        {editor}
                      </div>
                    );
                  }

                  return (
                    <div key={ann.id}>
                      <div
                        className={`as-ann-pin ${highlighted ? "is-highlighted" : ""}`}
                        style={{ left: `${ann.rx * 100}%`, top: `${ann.ry * 100}%` }}
                        onMouseEnter={() => p.setHoveredAnnId(ann.id)}
                        onMouseLeave={() => p.setHoveredAnnId(null)}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => { e.stopPropagation(); p.setEditingAnnId(ann.id); }}
                      >
                        <span className="as-ann-pin-dot">{idx + 1}</span>
                        {ann.note.trim() && <span className="as-ann-pin-tag">{ann.note.trim()}</span>}
                      </div>
                      {editor}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="as-empty-stage" data-testid="as-empty-screen">
              <div className="as-empty-icon">
                <UiIcon name="monitor" size={22} />
              </div>
              <div className="as-empty-title">
                {L(`「${activeDisplayName}」实时画布未捕获`, `"${activeDisplayName}" Live Stage Idle`)}
              </div>
              <div className="as-empty-desc">
                {activeObs?.summaryText ||
                  activeSnap.lastStateSummary ||
                  L(
                    "通过 WGC 后台通道静默捕获目标窗口画面，不抢占当前前台焦点；停泊到虚拟副屏后可固定 1280×800 画幅。",
                    "Capture the target window via background WGC without stealing focus, or park it onto the virtual stage.",
                  )}
              </div>
              <div className="as-row" style={{ justifyContent: "center" }}>
                {activeSnap.profile.launchTarget ? (
                  <button
                    type="button"
                    className="btn small primary"
                    data-testid="as-launch-and-stage-btn"
                    disabled={p.stagingBusy}
                    onClick={() => void p.handleStageWindow()}
                  >
                    <UiIcon name="play" size={12} />
                    <span>{p.stagingBusy ? L("拉起并载入中…", "Launching…") : L("启动应用并载入舞台", "Launch & Load Stage")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn small primary"
                    onClick={() => p.openOnboardingWizard(activeSnap.profile)}
                  >
                    <UiIcon name="sparkles" size={12} />
                    <span>{L("配置启动方式并试运行", "Setup Launch & Probe")}</span>
                  </button>
                )}
                <button type="button" className="btn small" disabled={p.observing} onClick={() => void p.handleObserve()}>
                  <UiIcon name="eye" size={12} />
                  <span>{p.observing ? L("捕获中…", "Capturing…") : L("捕获当前画面", "Capture Frame")}</span>
                </button>
                <button type="button" className="btn small ghost" onClick={() => p.setLiveStream(true)}>
                  <UiIcon name="activity" size={12} />
                  <span>{L("开启实时画面流", "Live Stream")}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </main>
    </>
  );
}
