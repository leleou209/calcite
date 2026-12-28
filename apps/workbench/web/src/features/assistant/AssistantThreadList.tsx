/**
 * U06 assistant —— 会话记录管理弹出列表（置顶 / IME 安全重命名 / 切换 / 删除）。
 */
import type { MutableRefObject } from "react";
import type { AssistantThreadSummary } from "../../api/transport.ts";
import { CalciteMenu } from "../../components/CalciteUi.tsx";
import { IconClose, UiIcon } from "../../components/icons.tsx";
import type { LocaleId } from "../../lib/i18n.ts";

export interface AssistantThreadListProps {
  locale: LocaleId;
  L: (zh: string, en: string) => string;
  activeGraphName?: string | null;
  threads: AssistantThreadSummary[];
  threadId: string | null;
  loading: boolean;
  busy: boolean;
  streaming: boolean;
  pinnedThreadIds: string[];
  renamingThreadId: string | null;
  renameDraft: string;
  renameComposingRef: MutableRefObject<boolean>;
  onClose: () => void;
  onSwitchThread: (id: string) => void;
  onTogglePin: (id: string) => void;
  onStartRename: (id: string, initial: string) => void;
  onChangeRenameDraft: (val: string) => void;
  onCancelRename: () => void;
  onCommitRename: (id: string) => void;
  onDeleteThread: (id: string) => void;
}

export function AssistantThreadList(props: AssistantThreadListProps) {
  const { locale, L, activeGraphName, threads, threadId, loading, busy, streaming, pinnedThreadIds, renamingThreadId, renameDraft } = props;
  const scopeSubtitle = activeGraphName
    ? L(`${activeGraphName} · ${threads.length} 个会话`, `${activeGraphName} · ${threads.length} threads`)
    : L(`${threads.length} 个会话`, `${threads.length} threads`);
  return (
    <section className="assistant-threads-popover" data-testid="assistant-threads-popover">
      <div className="assistant-threads-popover-head">
        <UiIcon name="history" size={12} />
        <b style={{ fontSize: 11.5, flex: "none", whiteSpace: "nowrap" }}>{L("会话记录管理", "Conversation History")}</b>
        <span className="mono subtle assistant-threads-scope-meta" title={scopeSubtitle}>
          {scopeSubtitle}
        </span>
        <button
          type="button"
          className="icon-btn lite"
          aria-label={L("关闭会话管理", "Close thread manager")}
          onClick={props.onClose}
        >
          <IconClose size={12} />
        </button>
      </div>
      {threads.length === 0 ? (
        <div className="hint" style={{ padding: "8px 6px", fontSize: 11 }}>
          {loading ? L("正在加载会话…", "Loading threads…") : L("暂无会话记录", "No conversations yet")}
        </div>
      ) : (
        <div className="assistant-threads-popover-list">
          {[...threads]
            .sort((a, b) => {
              const ap = pinnedThreadIds.includes(a.threadId) ? 1 : 0;
              const bp = pinnedThreadIds.includes(b.threadId) ? 1 : 0;
              if (ap !== bp) return bp - ap;
              return b.updatedAt - a.updatedAt;
            })
            .slice(0, 20)
            .map((thread) => {
              const rawTitle = (thread.title ?? "").trim();
              const displayTitle =
                locale === "en-US" && (!rawTitle || rawTitle === "新助手会话" || rawTitle === "新的对话")
                  ? "New Assistant Thread"
                  : rawTitle || L("新对话", "New Chat");
              const isCurrent = thread.threadId === threadId;
              const isPinned = pinnedThreadIds.includes(thread.threadId);
              const isRenaming = renamingThreadId === thread.threadId;
              return (
                <div
                  key={thread.threadId}
                  className={`assistant-thread-row ${isCurrent ? "active" : ""}`}
                  data-testid={`assistant-thread-row-${thread.threadId}`}
                >
                  {isRenaming ? (
                    <input
                      type="text"
                      className="assistant-thread-rename-input"
                      data-testid="assistant-thread-rename-input"
                      autoFocus
                      value={renameDraft}
                      onChange={(e) => props.onChangeRenameDraft(e.target.value)}
                      onCompositionStart={() => { props.renameComposingRef.current = true; }}
                      onCompositionEnd={() => { props.renameComposingRef.current = false; }}
                      onBlur={() => props.onCommitRename(thread.threadId)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          props.onCancelRename();
                          return;
                        }
                        if (e.key === "Enter" && !props.renameComposingRef.current && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          props.onCommitRename(thread.threadId);
                        }
                      }}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        className="assistant-thread-row-main"
                        title={displayTitle}
                        onClick={() => props.onSwitchThread(thread.threadId)}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          props.onStartRename(thread.threadId, rawTitle || displayTitle);
                        }}
                      >
                        {isPinned && (
                          <span className="assistant-thread-pin-icon" aria-hidden="true">
                            <UiIcon name="pin" size={11} />
                          </span>
                        )}
                        <span className="assistant-thread-item-title">{displayTitle}</span>
                      </button>
                      <span className="mono assistant-thread-row-meta">
                        {L(`${thread.messageCount} 条`, `${thread.messageCount}`)}
                      </span>
                      <span className="assistant-thread-row-actions">
                        <CalciteMenu
                          align="end"
                          side="bottom"
                          testId={`assistant-thread-menu-${thread.threadId}`}
                          trigger={
                            <button
                              type="button"
                              className="assistant-thread-more-btn"
                              data-testid={`assistant-thread-more-${thread.threadId}`}
                              aria-label={L("会话操作", "Thread actions")}
                              title={L("会话操作", "Thread actions")}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <UiIcon name="more-vertical" size={13} />
                            </button>
                          }
                          items={[
                            {
                              key: "pin",
                              label: isPinned ? L("取消置顶", "Unpin") : L("置顶", "Pin"),
                              icon: <UiIcon name="pin" size={13} />,
                              onSelect: () => props.onTogglePin(thread.threadId),
                            },
                            {
                              key: "rename",
                              label: L("编辑名称", "Rename"),
                              icon: <UiIcon name="edit" size={13} />,
                              testId: `assistant-thread-rename-${thread.threadId}`,
                              onSelect: () => props.onStartRename(thread.threadId, rawTitle || displayTitle),
                            },
                            { kind: "separator", key: "sep-danger" },
                            {
                              key: "delete",
                              label: L("删除", "Delete"),
                              icon: <UiIcon name="trash" size={13} />,
                              danger: true,
                              disabled: busy || streaming,
                              testId: `assistant-thread-delete-${thread.threadId}`,
                              onSelect: () => props.onDeleteThread(thread.threadId),
                            },
                          ]}
                        />
                      </span>
                    </>
                  )}
                </div>
              );
            })}
        </div>
      )}
    </section>
  );
}
