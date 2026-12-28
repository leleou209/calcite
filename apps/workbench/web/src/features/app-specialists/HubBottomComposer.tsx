/**
 * @calcite/workbench —— 应用专员中控台底部悬浮 AI 派单与接管直控指令栏。
 */
import type { RefObject } from "react";
import type {
  AppSpecialistRuntimeSnapshot,
  AppSpecialistTicket,
  AppTicketMode,
  AppTicketPriority,
} from "@calcite/contract";
import { CalciteSelect, type CalciteSelectOption } from "../../components/CalciteUi.tsx";
import { UiIcon } from "../../components/icons/index.tsx";
import { fmtPct, type CanvasAnnotation } from "../../components/app-specialist-annotations.ts";
import { getVerdictBadge, type ModalKind, type StageMode } from "./types.ts";

export interface HubBottomComposerProps {
  L: (zh: string, en: string) => string;
  activeSnap: AppSpecialistRuntimeSnapshot;
  activeDisplayName: string;
  pendingConfirmTicket: AppSpecialistTicket | null;
  latestTicket: AppSpecialistTicket | null;
  activeQueueCount: number;
  dispatching: boolean;
  canvasTakeover: boolean;
  isAnnotating: boolean;
  directInputMode: boolean;
  setDirectInputMode: React.Dispatch<React.SetStateAction<boolean>>;
  setStageMode: React.Dispatch<React.SetStateAction<StageMode>>;
  setActiveModal: React.Dispatch<React.SetStateAction<ModalKind>>;
  annotations: CanvasAnnotation[];
  setAnnotations: React.Dispatch<React.SetStateAction<CanvasAnnotation[]>>;
  hoveredAnnId: string | null;
  setHoveredAnnId: React.Dispatch<React.SetStateAction<string | null>>;
  editingAnnId: string | null;
  setEditingAnnId: React.Dispatch<React.SetStateAction<string | null>>;
  removeAnnotation: (id: string) => void;
  ticketTargetHint: string;
  setTicketTargetHint: (v: string) => void;
  ticketTask: string;
  setTicketTask: (v: string) => void;
  ticketMode: AppTicketMode;
  setTicketMode: (v: AppTicketMode) => void;
  ticketPriority: AppTicketPriority;
  setTicketPriority: (v: AppTicketPriority) => void;
  modeOptions: CalciteSelectOption[];
  priorityOptions: CalciteSelectOption[];
  quickTypeText: string;
  setQuickTypeText: (v: string) => void;
  interacting: boolean;
  plusMenuOpen: boolean;
  setPlusMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  modeMenuOpen: boolean;
  setModeMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  composerRef: RefObject<HTMLTextAreaElement>;
  handleDispatch: (override?: {
    task: string;
    mode: AppTicketMode;
    priority: AppTicketPriority;
    targetHint?: string;
    confirmed?: boolean;
  }) => Promise<void>;
  handleCanvasInteract: (payload: {
    kind: "click" | "double_click" | "right_click" | "scroll" | "drag" | "type" | "hotkey";
    text?: string;
    keys?: string;
  }) => Promise<void>;
}

export function HubBottomComposer(p: HubBottomComposerProps) {
  const { L, activeSnap, pendingConfirmTicket, latestTicket } = p;

  return (
    <section className="as-composer-dock" data-testid="as-dispatch-card">
      {pendingConfirmTicket ? (
        <div className="as-composer-strip tone-warn">
          <div className="as-composer-strip-main">
            <UiIcon name="alert" size={13} />
            <span className="as-composer-strip-text">
              <strong>{L("请示确认：", "Confirm: ")}</strong>
              {pendingConfirmTicket.proposedAction || pendingConfirmTicket.task}
            </span>
          </div>
          <div className="as-row" style={{ gap: 6, flexWrap: "nowrap" }}>
            <button type="button" className="btn small ghost" onClick={() => p.setActiveModal("tickets")}>
              {L("详情", "Details")}
            </button>
            <button
              type="button"
              className="btn small primary"
              data-testid={`as-confirm-ticket-${pendingConfirmTicket.ticketId}`}
              disabled={p.dispatching}
              onClick={() =>
                void p.handleDispatch({
                  task: pendingConfirmTicket.task,
                  mode: pendingConfirmTicket.mode,
                  priority: pendingConfirmTicket.priority,
                  targetHint: pendingConfirmTicket.targetHint,
                  confirmed: true,
                })
              }
            >
              <UiIcon name="check" size={11} />
              <span>{L("确认放行", "Approve")}</span>
            </button>
          </div>
        </div>
      ) : activeSnap.activeTicket ? (
        <div className="as-composer-strip">
          <div className="as-composer-strip-main">
            <span className="as-status-dot tone-busy" />
            <span className="as-composer-strip-text">
              {L("专员执行中：", "Running: ")}
              {activeSnap.activeTicket.task}
            </span>
          </div>
          <button type="button" className="btn small ghost" onClick={() => p.setActiveModal("tickets")}>
            {L(`队列 ${p.activeQueueCount}`, `Queue ${p.activeQueueCount}`)}
          </button>
        </div>
      ) : p.canvasTakeover ? (
        <div className="as-composer-strip">
          <div className="as-composer-strip-main">
            <UiIcon name="unlock" size={12} />
            <span className="as-composer-strip-text">
              {L("接管中 · 支持左/右键、拖拽、滚轮与按键直传（中文粘贴点右侧「直控输入」 · Esc 退出）", "Takeover · Click/Right-click/Drag/Scroll/Keys live · Esc to exit")}
            </span>
          </div>
          <button
            type="button"
            className="btn small ghost"
            data-testid="as-toggle-direct-input-btn"
            onClick={() => p.setDirectInputMode((v) => !v)}
          >
            {p.directInputMode ? L("切回 AI 派单", "Back to AI Dispatch") : L("直控键盘输入", "Direct Keyboard")}
          </button>
        </div>
      ) : p.isAnnotating ? (
        <div className="as-composer-strip">
          <div className="as-composer-strip-main">
            <UiIcon name="pen-tool" size={12} />
            <span className="as-composer-strip-text">
              {L("画面批注模式 · 单击标点 / 拖拽拉框，派发时自动附带相对坐标", "Annotate mode · Click to pin or drag to box regions")}
            </span>
          </div>
          <button type="button" className="btn small ghost" onClick={() => p.setStageMode("watch")}>
            {L("完成批注", "Done")}
          </button>
        </div>
      ) : (
        <div className="as-composer-strip">
          <div className="as-composer-strip-main">
            <UiIcon name="sparkles" size={12} />
            <span className="as-composer-strip-text">
              {latestTicket
                ? `${getVerdictBadge(latestTicket.verdict, latestTicket.status, L).text} · ${latestTicket.summary || latestTicket.task}`
                : activeSnap.profile.safetyPolicy.mode === "readonly"
                  ? L("只读保护模式 · write 工单将被守门拒绝", "Read-only protection active")
                  : L("自主守门就绪 · 与业务节点 / AI 助手共用优先级队列", "Autonomous guard ready · Shared priority queue")}
            </span>
          </div>
          <button type="button" className="btn small ghost" onClick={() => p.setActiveModal("tickets")}>
            {L(`裁决记录 (${activeSnap.recentTickets.length})`, `History (${activeSnap.recentTickets.length})`)}
          </button>
        </div>
      )}

      {!p.directInputMode && (p.annotations.length > 0 || p.ticketTargetHint.trim()) && (
        <div className="as-composer-chips" data-testid="as-annotation-chips">
          {p.ticketTargetHint.trim() && (
            <span className="as-ann-chip is-target">
              <UiIcon name="target" size={11} />
              <span>{p.ticketTargetHint.trim()}</span>
              <button type="button" className="as-chip-x" title={L("清除目标提示", "Clear target hint")} onClick={() => p.setTicketTargetHint("")}>
                <UiIcon name="close" size={10} />
              </button>
            </span>
          )}
          {p.annotations.map((ann, idx) => (
            <span
              key={ann.id}
              className={`as-ann-chip ${p.hoveredAnnId === ann.id || p.editingAnnId === ann.id ? "is-highlighted" : ""}`}
              onMouseEnter={() => p.setHoveredAnnId(ann.id)}
              onMouseLeave={() => p.setHoveredAnnId(null)}
              onClick={() => p.setEditingAnnId(ann.id)}
            >
              <UiIcon name={ann.kind === "box" ? "crop" : "pin"} size={11} />
              <span>
                #{idx + 1} {ann.note.trim() || (ann.kind === "box" ? L("框选区", "Box") : L("标点", "Pin"))} ({fmtPct(ann.rx)}, {fmtPct(ann.ry)})
              </span>
              <button
                type="button"
                className="as-chip-x"
                title={L("删除批注", "Remove")}
                onClick={(e) => {
                  e.stopPropagation();
                  p.removeAnnotation(ann.id);
                }}
              >
                <UiIcon name="close" size={10} />
              </button>
            </span>
          ))}
          {p.annotations.length > 0 && (
            <button
              type="button"
              className="btn small ghost"
              style={{ height: 22, padding: "0 7px", fontSize: 10.5 }}
              onClick={() => {
                p.setAnnotations([]);
                p.setEditingAnnId(null);
              }}
            >
              {L("清空批注", "Clear")}
            </button>
          )}
        </div>
      )}

      {p.directInputMode && p.canvasTakeover ? (
        <div className="as-composer-row" data-testid="as-canvas-takeover-bar">
          <input
            className="as-composer-input"
            style={{ padding: "5px 8px" }}
            data-testid="as-quick-type-input"
            placeholder={L("直接粘贴文本到目标应用当前光标处（保护原剪贴板，Enter 发送）…", "Paste text directly into target app (Enter to send)...")}
            value={p.quickTypeText}
            onChange={(e) => p.setQuickTypeText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && p.quickTypeText.trim()) {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                e.preventDefault();
                void p.handleCanvasInteract({ kind: "type", text: p.quickTypeText });
              }
            }}
          />
          <button
            type="button"
            className="as-composer-mode-chip"
            disabled={p.interacting}
            onClick={() => void p.handleCanvasInteract({ kind: "hotkey", keys: "Enter" })}
          >
            Enter
          </button>
          <button
            type="button"
            className="as-composer-mode-chip"
            disabled={p.interacting}
            onClick={() => void p.handleCanvasInteract({ kind: "hotkey", keys: "Esc" })}
          >
            Esc
          </button>
          <button
            type="button"
            className="as-send-btn"
            disabled={p.interacting || !p.quickTypeText.trim()}
            title={L("粘贴输入到目标窗口", "Paste into window")}
            onClick={() => void p.handleCanvasInteract({ kind: "type", text: p.quickTypeText })}
          >
            <UiIcon name="send" size={14} />
          </button>
        </div>
      ) : (
        <div className="as-composer-row">
          <button
            type="button"
            className="as-composer-icon-btn"
            data-testid="as-composer-plus-btn"
            title={L("添加批注、目标提示或快捷指令", "Add annotation, target hint or preset")}
            onClick={() => {
              p.setPlusMenuOpen((v) => !v);
              p.setModeMenuOpen(false);
            }}
          >
            <UiIcon name="plus" size={15} />
          </button>

          {p.plusMenuOpen && (
            <div className="as-popover-up align-left" data-testid="as-composer-plus-menu">
              <div className="as-field">
                <label className="as-label">{L("目标提示（可选，如：文件传输助手）", "Target Hint (optional)")}</label>
                <input
                  className="as-input"
                  data-testid="as-dispatch-target-input"
                  placeholder={L("如：文件传输助手 / 某群聊", "e.g. File Transfer")}
                  value={p.ticketTargetHint}
                  onChange={(e) => p.setTicketTargetHint(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) p.setPlusMenuOpen(false);
                  }}
                />
              </div>
              <button
                type="button"
                className="as-popover-action"
                onClick={() => {
                  p.setStageMode("annotate");
                  p.setPlusMenuOpen(false);
                }}
              >
                <UiIcon name="pen-tool" size={13} />
                <span>{L("在画面上标点 / 框选功能批注", "Pin or box regions on screen")}</span>
              </button>
              <button
                type="button"
                className="as-popover-action"
                onClick={() => {
                  p.setTicketMode("read");
                  p.setTicketTask(L("读取当前界面摘要并汇报关键未读信息", "Read current screen summary and key unread items"));
                  p.setPlusMenuOpen(false);
                  p.composerRef.current?.focus();
                }}
              >
                <UiIcon name="eye" size={13} />
                <span>{L("填入只读感知模板：读取界面摘要", "Preset: Read screen summary")}</span>
              </button>
              {p.canvasTakeover && (
                <button
                  type="button"
                  className="as-popover-action"
                  onClick={() => {
                    p.setDirectInputMode(true);
                    p.setPlusMenuOpen(false);
                  }}
                >
                  <UiIcon name="terminal" size={13} />
                  <span>{L("切换到直控键盘粘贴模式", "Switch to direct keyboard paste")}</span>
                </button>
              )}
            </div>
          )}

          <textarea
            ref={p.composerRef}
            rows={1}
            className="as-composer-input"
            data-testid="as-dispatch-task-input"
            placeholder={L(
              `给「${p.activeDisplayName}」下达指令，如：跟老师发一个老师好（Enter 派发）`,
              `Instruct ${p.activeDisplayName}... (Enter to dispatch)`,
            )}
            value={p.ticketTask}
            onChange={(e) => p.setTicketTask(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void p.handleDispatch();
              }
            }}
          />

          <button
            type="button"
            className={`as-composer-mode-chip ${p.ticketMode === "write" ? "is-write" : ""}`}
            data-testid="as-dispatch-mode-btn"
            title={L("切换只读感知 / 写交互模式与优先级", "Switch read/write mode & priority")}
            onClick={() => {
              p.setModeMenuOpen((v) => !v);
              p.setPlusMenuOpen(false);
            }}
          >
            <UiIcon name={p.ticketMode === "write" ? "shield" : "eye"} size={12} />
            <span>
              {p.ticketMode === "write" ? L("写·守门", "Write") : L("只读", "Read")}
              {p.ticketPriority !== "normal" ? ` · ${p.ticketPriority}` : ""}
            </span>
          </button>

          {p.modeMenuOpen && (
            <div className="as-popover-up align-right" data-testid="as-dispatch-mode-menu">
              <div className="as-field">
                <label className="as-label">{L("执行权限模式", "Execution Mode")}</label>
                <CalciteSelect
                  compact
                  testId="as-dispatch-mode"
                  value={p.ticketMode}
                  onValueChange={(v) => p.setTicketMode(v as AppTicketMode)}
                  options={p.modeOptions}
                />
              </div>
              <div className="as-field">
                <label className="as-label">{L("队列优先级", "Queue Priority")}</label>
                <CalciteSelect
                  compact
                  testId="as-dispatch-priority"
                  value={p.ticketPriority}
                  onValueChange={(v) => p.setTicketPriority(v as AppTicketPriority)}
                  options={p.priorityOptions}
                />
              </div>
            </div>
          )}

          <button
            type="button"
            className={`as-composer-icon-btn ${p.isAnnotating ? "is-active" : ""}`}
            title={p.isAnnotating ? L("退出画面批注模式", "Exit annotate mode") : L("在画面上圈点批注区域", "Annotate regions on screen")}
            onClick={() => p.setStageMode((m) => (m === "annotate" ? "watch" : "annotate"))}
          >
            <UiIcon name="pen-tool" size={14} />
          </button>

          <button
            type="button"
            className="as-send-btn"
            data-testid="as-dispatch-submit-btn"
            disabled={p.dispatching || (!p.ticketTask.trim() && p.annotations.length === 0)}
            title={p.dispatching ? L("专员执行中…", "Executing…") : L("派发工单 (Enter)", "Dispatch ticket (Enter)")}
            onClick={() => void p.handleDispatch()}
          >
            <UiIcon name={p.dispatching ? "activity" : "send"} size={14} />
          </button>
        </div>
      )}
    </section>
  );
}
