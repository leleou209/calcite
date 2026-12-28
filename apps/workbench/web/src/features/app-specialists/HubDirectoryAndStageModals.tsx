/**
 * @calcite/workbench —— 应用专员中控台弹窗集：专员目录、虚拟副屏舞台控制、工单队列与摘要原文。
 */
import type {
  AppSpecialistObserveResult,
  AppSpecialistProfile,
  AppSpecialistRuntimeSnapshot,
  AppTicketMode,
  AppTicketPriority,
} from "@calcite/contract";
import { UiIcon } from "../../components/icons/index.tsx";
import {
  getStateBadge,
  getVerdictBadge,
  type DisplayInfoState,
  type ModalKind,
  type VddStatusState,
} from "./types.ts";

export interface HubDirectoryAndStageModalsProps {
  L: (zh: string, en: string) => string;
  locale: "zh-CN" | "en-US";
  activeModal: ModalKind;
  setActiveModal: React.Dispatch<React.SetStateAction<ModalKind>>;
  snapshots: AppSpecialistRuntimeSnapshot[];
  activeSnap: AppSpecialistRuntimeSnapshot | null;
  activeObs?: AppSpecialistObserveResult;
  activeDisplayName: string;
  setSelectedAppId: (id: string) => void;
  loadAll: (silent?: boolean) => Promise<void>;
  openOnboardingWizard: (existing?: AppSpecialistProfile | null) => void;
  onOpenEnvSettings?: () => void;
  displayInfo: DisplayInfoState;
  vddStatusLoaded: boolean;
  vddStatus: VddStatusState;
  vddReady: boolean;
  isActiveStaged: boolean;
  stagedSnapshots: AppSpecialistRuntimeSnapshot[];
  stagingBusy: boolean;
  refreshDisplays: () => Promise<void>;
  handleStageWindow: () => Promise<void>;
  handleUnstageWindow: (targetAppId?: string) => Promise<void>;
  handleUnstageAll: () => Promise<void>;
  handleVddAction: (action: "install" | "mount" | "unmount" | "clean") => Promise<void>;
  activeQueueCount: number;
  dispatching: boolean;
  handleCancelTicket: (ticketId: string) => Promise<void>;
  handleDispatch: (override?: {
    task: string;
    mode: AppTicketMode;
    priority: AppTicketPriority;
    targetHint?: string;
    confirmed?: boolean;
  }) => Promise<void>;
}

export function HubDirectoryAndStageModals(p: HubDirectoryAndStageModalsProps) {
  const { L, activeModal, activeSnap, activeObs, activeDisplayName } = p;

  if (activeModal === "specialists") {
    return (
      <div className="as-modal-backdrop" onClick={() => p.setActiveModal(null)}>
        <div className="as-modal" data-testid="as-directory" onClick={(e) => e.stopPropagation()}>
          <div className="as-modal-head">
            <span className="as-modal-title">
              <UiIcon name="robot" size={15} />
              <span>{L("应用专员目录（全系统独一）", "App Specialists Directory")}</span>
            </span>
            <div className="as-row">
              <button
                type="button"
                className="btn small ghost"
                data-testid="as-refresh-btn"
                title={L("刷新列表", "Refresh")}
                onClick={() => void p.loadAll(false)}
              >
                <UiIcon name="refresh" size={13} />
              </button>
              <button
                type="button"
                className="btn small primary"
                data-testid="as-create-toggle-btn"
                onClick={() => p.openOnboardingWizard(null)}
              >
                <UiIcon name="sparkles" size={12} />
                <span>{L("新建专员向导", "Onboard New App")}</span>
              </button>
              <button type="button" className="btn small ghost" onClick={() => p.setActiveModal(null)}>
                <UiIcon name="close" size={14} />
              </button>
            </div>
          </div>

          <div className="as-modal-body">
            <div className="as-list">
              {p.snapshots.map((snap) => {
                const badge = getStateBadge(snap.state, L);
                const selected = activeSnap?.profile.appId === snap.profile.appId;
                return (
                  <button
                    key={snap.profile.appId}
                    type="button"
                    className={`as-item ${selected ? "is-active" : ""}`}
                    data-testid={`as-item-${snap.profile.appId}`}
                    onClick={() => {
                      p.setSelectedAppId(snap.profile.appId);
                      p.setActiveModal(null);
                    }}
                  >
                    <div className="as-item-top">
                      <span className="as-item-name">
                        {p.locale === "en-US" ? snap.profile.displayNameEn : snap.profile.displayName}
                      </span>
                      <div className="as-row" style={{ gap: 5 }}>
                        {snap.stagedWindow && (
                          <span className="as-pill tone-busy">
                            {snap.stagedWindow.stagedRect.width}×{snap.stagedWindow.stagedRect.height}
                          </span>
                        )}
                        <span className={`as-pill ${badge.cls}`}>{badge.text}</span>
                      </div>
                    </div>
                    <div className="as-item-meta">
                      <span>
                        {snap.profile.appId} · {snap.profile.processHint} · {snap.profile.preferredChannel}
                      </span>
                      <span>
                        {L(
                          `排队 ${snap.queuedTickets.length} · 累计 ${snap.stats.totalTickets}`,
                          `Q:${snap.queuedTickets.length} · #${snap.stats.totalTickets}`,
                        )}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="as-modal-foot">
            <span className="hint" style={{ fontSize: 11 }}>
              {L("同应用严格串行排错、跨应用真并行，安全由专员结合现场自主裁决。", "Serialized per app, parallel across apps, autonomous safety verdicts.")}
            </span>
            {p.onOpenEnvSettings && (
              <button
                type="button"
                className="btn small"
                data-testid="as-open-env-settings-btn"
                onClick={() => {
                  p.setActiveModal(null);
                  p.onOpenEnvSettings?.();
                }}
              >
                <UiIcon name="settings" size={12} />
                <span>{L("环境检测", "Check Env")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (activeModal === "stage" && activeSnap) {
    return (
      <div className="as-modal-backdrop" onClick={() => p.setActiveModal(null)}>
        <div className="as-modal" data-testid="as-stage-bar" onClick={(e) => e.stopPropagation()}>
          <div className="as-modal-head">
            <span className="as-modal-title">
              <UiIcon name="monitor" size={15} />
              <span>{L("虚拟副屏与舞台停泊控制", "Virtual Display & Stage Controls")}</span>
            </span>
            <button type="button" className="btn small ghost" onClick={() => p.setActiveModal(null)}>
              <UiIcon name="close" size={14} />
            </button>
          </div>

          <div className="as-modal-body">
            <div className="as-card">
              <div className="as-card-head">
                <span className="as-card-title">{L("当前显示器拓扑", "Display Topology")}</span>
                <button type="button" className="btn small ghost" onClick={() => void p.refreshDisplays()}>
                  <UiIcon name="refresh" size={12} />
                  <span>{L("重新探测", "Probe")}</span>
                </button>
              </div>
              <div className="as-row">
                <span className={`as-pill ${p.vddReady ? "tone-ok" : "tone-warn"}`}>
                  <UiIcon name="monitor" size={11} />
                  <span>
                    {p.displayInfo.virtualDisplayCount > 0
                      ? L(`虚拟副屏已就绪 (${p.displayInfo.displays.length} 屏)`, `Virtual Display Ready (${p.displayInfo.displays.length})`)
                      : p.displayInfo.displays.length > 1
                        ? L(`扩展副屏可用 (${p.displayInfo.displays.length} 屏)`, `Secondary Display Ready (${p.displayInfo.displays.length})`)
                        : L("仅主屏 · 固定画幅相对坐标模式", "Primary Only · Fixed-Geometry Mode")}
                  </span>
                </span>
                {activeSnap.stagedWindow && (
                  <span className="as-pill tone-busy">
                    {activeSnap.stagedWindow.onVirtualDisplay
                      ? L(
                          `已停泊副屏 ${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`,
                          `Parked Off-Screen ${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`,
                        )
                      : L(
                          `已锁死画幅 ${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`,
                          `Locked ${activeSnap.stagedWindow.stagedRect.width}×${activeSnap.stagedWindow.stagedRect.height}`,
                        )}
                  </span>
                )}
              </div>
            </div>

            <div className="as-card">
              <div className="as-card-head">
                <span className="as-card-title">
                  {L(`当前专员舞台操作 · ${activeDisplayName}`, `Window Stage · ${activeDisplayName}`)}
                </span>
                <span className={`as-pill ${p.isActiveStaged ? "tone-ok" : ""}`}>
                  {p.isActiveStaged ? L("已停泊舞台", "Staged") : L("未停泊（在主屏）", "On Primary")}
                </span>
              </div>
              <div className="as-row">
                {p.isActiveStaged ? (
                  <>
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid="as-unstage-window-btn"
                      disabled={p.stagingBusy}
                      onClick={() => void p.handleUnstageWindow()}
                    >
                      <UiIcon name="close" size={12} />
                      <span>{p.stagingBusy ? L("处理中…", "Working…") : L("拉回主屏并清理", "Return & Clean")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn small ghost"
                      data-testid="as-stage-window-btn"
                      disabled={p.stagingBusy}
                      onClick={() => void p.handleStageWindow()}
                    >
                      <UiIcon name="refresh" size={12} />
                      <span>{L("重新校准画幅", "Recalibrate Size")}</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn small primary"
                    data-testid="as-stage-window-btn"
                    disabled={p.stagingBusy}
                    onClick={() => void p.handleStageWindow()}
                  >
                    <UiIcon name="monitor" size={12} />
                    <span>{p.stagingBusy ? L("移入中…", "Staging…") : L("移入舞台 / 固定画幅", "Stage & Lock Size")}</span>
                  </button>
                )}
                {p.stagedSnapshots.length > 0 && (
                  <button
                    type="button"
                    className="btn small ghost"
                    data-testid="as-unstage-all-btn"
                    disabled={p.stagingBusy}
                    onClick={() => void p.handleUnstageAll()}
                  >
                    <span>{L(`全部归还主屏 (${p.stagedSnapshots.length})`, `Return All (${p.stagedSnapshots.length})`)}</span>
                  </button>
                )}
              </div>

              {p.stagedSnapshots.length > 0 && (
                <div className="as-list" style={{ marginTop: 4 }}>
                  {p.stagedSnapshots.map((s) => (
                    <div key={s.profile.appId} className="as-ticket" style={{ padding: "7px 10px" }}>
                      <div className="as-card-head">
                        <div className="as-row" style={{ gap: 6 }}>
                          <span className="as-item-name" style={{ fontSize: 12 }}>
                            {p.locale === "en-US" ? s.profile.displayNameEn : s.profile.displayName}
                          </span>
                          <span className="as-pill tone-busy">
                            {s.stagedWindow!.onVirtualDisplay ? L("虚拟副屏", "Virtual") : L("主屏锁幅", "Locked")} ·{" "}
                            {s.stagedWindow!.stagedRect.width}×{s.stagedWindow!.stagedRect.height}
                          </span>
                        </div>
                        <button
                          type="button"
                          className="btn small ghost"
                          disabled={p.stagingBusy}
                          onClick={() => void p.handleUnstageWindow(s.profile.appId)}
                        >
                          {L("拉回主屏", "Return")}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="as-card">
              <div className="as-card-title">{L("虚拟副屏驱动管理 (VDD)", "Virtual Display Driver (VDD)")}</div>
              <div className="as-row">
                {p.vddStatusLoaded &&
                  !p.vddStatus.driverInstalled &&
                  !p.vddStatus.driverRunning &&
                  p.displayInfo.virtualDisplayCount === 0 &&
                  p.vddStatus.installerAvailable && (
                    <button
                      type="button"
                      className="btn small primary"
                      data-testid="as-vdd-install-btn"
                      disabled={p.stagingBusy}
                      onClick={() => void p.handleVddAction("install")}
                    >
                      <UiIcon name="monitor" size={12} />
                      <span>{L("安装官方签名虚拟屏驱动", "Install Signed VDD Driver")}</span>
                    </button>
                  )}
                {p.vddStatus.driverRunning && !p.vddStatus.activeMounted && (
                  <button
                    type="button"
                    className="btn small"
                    data-testid="as-vdd-mount-btn"
                    disabled={p.stagingBusy}
                    onClick={() => void p.handleVddAction("mount")}
                  >
                    <UiIcon name="plus" size={12} />
                    <span>{L("热插虚拟副屏", "Hot-Plug Virtual Display")}</span>
                  </button>
                )}
                {p.vddStatus.activeMounted && (
                  <button
                    type="button"
                    className="btn small"
                    data-testid="as-vdd-unmount-btn"
                    disabled={p.stagingBusy}
                    onClick={() => void p.handleVddAction("unmount")}
                  >
                    <UiIcon name="close" size={12} />
                    <span>{L("拔除虚拟副屏", "Unplug Virtual Display")}</span>
                  </button>
                )}
                {(p.displayInfo.staleVirtualRegCount > 0 || p.vddStatus.staleRegistryCount > 0) && (
                  <button
                    type="button"
                    className="btn small ghost"
                    data-testid="as-vdd-clean-records-btn"
                    disabled={p.stagingBusy || p.vddStatus.activeMounted}
                    onClick={() => void p.handleVddAction("clean")}
                  >
                    <span>
                      {L(
                        `清理连接记录 (${Math.max(p.displayInfo.staleVirtualRegCount, p.vddStatus.staleRegistryCount)})`,
                        `Clean Reg (${Math.max(p.displayInfo.staleVirtualRegCount, p.vddStatus.staleRegistryCount)})`,
                      )}
                    </span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (activeModal === "tickets" && activeSnap) {
    return (
      <div className="as-modal-backdrop" onClick={() => p.setActiveModal(null)}>
        <div className="as-modal wide" data-testid="as-recent-tickets" onClick={(e) => e.stopPropagation()}>
          <div className="as-modal-head">
            <span className="as-modal-title">
              <UiIcon name="history" size={15} />
              <span>{L(`工单队列与自主安全裁决 · ${activeDisplayName}`, `Tickets & Verdicts · ${activeDisplayName}`)}</span>
            </span>
            <button type="button" className="btn small ghost" onClick={() => p.setActiveModal(null)}>
              <UiIcon name="close" size={14} />
            </button>
          </div>

          <div className="as-modal-body">
            <div className="as-stats">
              <div className="as-stat">
                <span className="as-stat-k">{L("已执行验真", "Executed")}</span>
                <span className="as-stat-v">{activeSnap.stats.executed}</span>
              </div>
              <div className="as-stat">
                <span className="as-stat-k">{L("请示确认", "Needs Confirm")}</span>
                <span className="as-stat-v">{activeSnap.stats.needsConfirmation}</span>
              </div>
              <div className="as-stat">
                <span className="as-stat-k">{L("守门拒绝", "Refused")}</span>
                <span className="as-stat-v">{activeSnap.stats.refused}</span>
              </div>
              <div className="as-stat">
                <span className="as-stat-k">{L("平均耗时", "Avg Latency")}</span>
                <span className="as-stat-v">
                  {activeSnap.stats.avgDurationMs > 0 ? `${(activeSnap.stats.avgDurationMs / 1000).toFixed(1)}s` : "—"}
                </span>
              </div>
            </div>

            {(activeSnap.activeTicket || activeSnap.queuedTickets.length > 0) && (
              <div className="as-card" data-testid="as-queue-card">
                <div className="as-card-title">
                  {L(`当前活跃与排队队列（${p.activeQueueCount}）`, `Active & Queued (${p.activeQueueCount})`)}
                </div>
                {activeSnap.activeTicket && (
                  <div className="as-ticket">
                    <div className="as-card-head">
                      <span className="as-pill tone-busy">
                        {L("正在执行", "Running")} · {activeSnap.activeTicket.ticketId}
                      </span>
                      <span className="hint" style={{ fontSize: 11 }}>
                        {activeSnap.activeTicket.callerId} · {activeSnap.activeTicket.mode} · {activeSnap.activeTicket.priority}
                      </span>
                    </div>
                    <div className="as-ticket-task">{activeSnap.activeTicket.task}</div>
                  </div>
                )}
                {activeSnap.queuedTickets.map((q) => (
                  <div key={q.ticketId} className="as-ticket">
                    <div className="as-card-head">
                      <span className="as-pill">
                        {L("排队中", "Queued")} · {q.priority} · {q.ticketId}
                      </span>
                      <button type="button" className="btn small ghost" onClick={() => void p.handleCancelTicket(q.ticketId)}>
                        <UiIcon name="close" size={12} />
                        <span>{L("取消", "Cancel")}</span>
                      </button>
                    </div>
                    <div className="as-ticket-task">{q.task}</div>
                  </div>
                ))}
              </div>
            )}

            <div className="as-card">
              <div className="as-card-title">
                {L(`近期工单与自主安全裁决（${activeSnap.recentTickets.length}）`, `Recent Tickets (${activeSnap.recentTickets.length})`)}
              </div>
              {activeSnap.recentTickets.length === 0 ? (
                <div className="hint" style={{ fontSize: 12 }}>
                  {L("暂无历史工单记录。可在底部 AI 指令栏直接派单，或让画布节点 / AI 助手派单。", "No ticket history yet.")}
                </div>
              ) : (
                activeSnap.recentTickets.map((tk) => {
                  const vb = getVerdictBadge(tk.verdict, tk.status, L);
                  return (
                    <div key={tk.ticketId} className="as-ticket" data-testid={`as-ticket-${tk.ticketId}`}>
                      <div className="as-card-head">
                        <div className="as-row">
                          <span className={`as-pill ${vb.cls}`}>{vb.text}</span>
                          <span className="as-pill">{tk.mode}</span>
                          <span className="hint" style={{ fontSize: 11 }}>
                            {tk.ticketId} · {tk.callerId}
                          </span>
                        </div>
                        <span className="hint" style={{ fontSize: 11 }}>
                          {tk.durationMs !== undefined ? `${(tk.durationMs / 1000).toFixed(1)}s` : ""}
                          {tk.evidence?.toolCalls !== undefined ? ` · ${tk.evidence.toolCalls} tools` : ""}
                        </span>
                      </div>
                      <div className="as-ticket-task">{tk.task}</div>
                      {tk.summary && <div className="as-ticket-body">{tk.summary}</div>}
                      {tk.reasoning && (
                        <div className="as-ticket-reason">
                          <strong>{L("专员判断依据：", "Specialist reasoning: ")}</strong>
                          {tk.reasoning}
                        </div>
                      )}
                      {tk.proposedAction && (
                        <div className="as-ticket-reason">
                          <strong>{L("拟执行动作：", "Proposed action: ")}</strong>
                          {tk.proposedAction}
                        </div>
                      )}
                      {tk.verdict === "needs_confirmation" && (
                        <div className="as-row" style={{ justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            className="btn small primary"
                            disabled={p.dispatching}
                            onClick={() =>
                              void p.handleDispatch({
                                task: tk.task,
                                mode: tk.mode,
                                priority: tk.priority,
                                targetHint: tk.targetHint,
                                confirmed: true,
                              })
                            }
                          >
                            <UiIcon name="check" size={12} />
                            <span>{L("确认并放行执行 (confirmed=true)", "Confirm & Execute")}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (activeModal === "summary" && activeSnap) {
    return (
      <div className="as-modal-backdrop" onClick={() => p.setActiveModal(null)}>
        <div className="as-modal" onClick={(e) => e.stopPropagation()}>
          <div className="as-modal-head">
            <span className="as-modal-title">
              <UiIcon name="file-text" size={15} />
              <span>{L("后台通道感知摘要", "Background Observation Summary")}</span>
            </span>
            <div className="as-row">
              {activeObs && (
                <span className={`as-pill ${activeObs.ok ? "tone-ok" : "tone-warn"}`}>
                  {activeObs.channel === "l2_vision"
                    ? L("L2 WGC 后台视觉", "L2 WGC Vision")
                    : activeObs.channel === "l1_uia"
                      ? L("L1 纯后台 UIA", "L1 UIA")
                      : L("未连通", "Offline")}
                </span>
              )}
              <button type="button" className="btn small ghost" onClick={() => p.setActiveModal(null)}>
                <UiIcon name="close" size={14} />
              </button>
            </div>
          </div>
          <div className="as-modal-body">
            <pre className="as-pre">
              {activeObs?.summaryText || activeSnap.lastStateSummary || L("暂无观测摘要", "No summary available")}
            </pre>
          </div>
        </div>
      </div>
    );
  }

  return null;
}
