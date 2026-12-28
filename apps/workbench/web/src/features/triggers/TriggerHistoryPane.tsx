/**
 * U11 · TriggerHistoryPane —— 触发执行历史追溯卡片。
 */
import type { TriggerHistoryRecord, WorkspaceTriggerItem } from "../../types.ts";
import { pickLocale, type LocaleId } from "../../lib/i18n.ts";
import { formatTriggerStatusLabel } from "../../lib/triggers-tree.ts";

export interface TriggerHistoryPaneProps {
  locale: LocaleId;
  isZh: boolean;
  selectedItem: WorkspaceTriggerItem | null;
  history: TriggerHistoryRecord[];
  onOpenGraphRun?: (graphId: string, runId: string) => void;
  onOpenAssistantThread?: (graphId: string, threadId: string) => void;
}

export function TriggerHistoryPane({
  locale,
  isZh,
  selectedItem,
  history,
  onOpenGraphRun,
  onOpenAssistantThread,
}: TriggerHistoryPaneProps) {
  const L = (zh: string, en: string) => pickLocale(locale, zh, en);
  return (
          <div className="triggers-section-card" data-testid="triggers-hub-history">
            <div className="triggers-section-title">
              <span>
                {selectedItem
                  ? L(`执行历史 · ${selectedItem.name}`, `History · ${selectedItem.name}`)
                  : L("工作区近期触发历史", "Recent Workspace Trigger History")}
              </span>
              <span style={{ fontSize: 11, color: "var(--text-3)" }}>
                {history.length} {L("条记录", "records")}
              </span>
            </div>
            {history.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-3)", padding: "6px 2px" }}>
                {L("暂无触发记录。点击上方「立即试跑」可验证完整链路。", "No trigger history yet. Click 'Run Now' to verify end-to-end.")}
              </div>
            ) : (
              <div className="triggers-history-list">
                {history.map((rec) => (
                  <div key={rec.fireId} className="triggers-history-row" data-testid={`hub-history-row-${rec.fireId}`}>
                    <div className="triggers-history-meta">
                      <div className="triggers-history-top">
                        <span
                          className={`trigger-status-dot is-${
                            rec.status === "succeeded"
                              ? "armed"
                              : rec.status === "failed"
                                ? "error"
                                : rec.status === "waiting_approval"
                                  ? "waiting_approval"
                                  : rec.status === "running"
                                    ? "running"
                                    : "paused"
                          }`}
                        />
                        <b>{rec.triggerName}</b>
                        <span className="left-trigger-src-tag">{rec.unitName}</span>
                        <span className="left-trigger-src-tag">{rec.reason}</span>
                        <span className="left-trigger-src-tag">{rec.status}</span>
                        <span className="mono" style={{ fontSize: 11, color: "var(--text-3)" }}>
                          {new Date(rec.firedAt).toLocaleString(isZh ? "zh-CN" : "en-US")}
                          {typeof rec.durationMs === "number" ? ` · ${rec.durationMs}ms` : ""}
                        </span>
                      </div>
                      {rec.payloadPreview && (
                        <div style={{ fontSize: 11.5, color: "var(--text-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {rec.payloadPreview}
                        </div>
                      )}
                      {rec.error && <div className="triggers-history-err">{rec.error}</div>}
                    </div>
                    <div style={{ display: "flex", gap: 6, flex: "none" }}>
                      {rec.runId && rec.graphId && onOpenGraphRun && (
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() => onOpenGraphRun(rec.graphId!, rec.runId!)}
                        >
                          {L("查看运行", "View Run")}
                        </button>
                      )}
                      {(rec.threadId || rec.escalatedThreadId) && rec.graphId && onOpenAssistantThread && (
                        <button
                          type="button"
                          className="btn small ghost"
                          onClick={() => onOpenAssistantThread(rec.graphId!, (rec.escalatedThreadId ?? rec.threadId)!)}
                        >
                          {rec.escalatedThreadId ? L("查看诊断", "Open Diagnosis") : L("打开会话", "Open Thread")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

  );
}
