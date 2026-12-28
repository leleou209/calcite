/**
 * U06 assistant —— 消息 / 提案 / 抽屉右键菜单（Portal）。
 */
import type { ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import type { AssistantMessage } from "../../api/transport.ts";
import type { LocaleId } from "../../lib/i18n.ts";
import type { CopilotProposal } from "../../types.ts";
import {
  formatConversationTranscript,
  formatProposalSummaryText,
  type AssistantContextTarget,
} from "./assistant-formatters.ts";

export interface AssistantContextMenuProps {
  locale: LocaleId;
  L: (zh: string, en: string) => string;
  ctxMenu: AssistantContextTarget | null;
  ctxPos: { target: AssistantContextTarget; left: number; top: number } | null;
  ctxMenuRef: RefObject<HTMLDivElement>;
  messages: AssistantMessage[];
  streaming: boolean;
  busy: boolean;
  onDismiss: () => void;
  onCopy: (text: string, toastMessage?: string) => void;
  onQuote: (text: string) => void;
  onAddSelectionFromMessage: (target: Extract<AssistantContextTarget, { kind: "message" }>) => void;
  onResend: (content: string) => void;
  onFollowUp: (text: string) => void;
  onTogglePreview: (proposal: CopilotProposal, messageId: string) => void;
  onApplyProposal: (proposal: CopilotProposal) => void;
  onNewThread: () => void;
  onCloseDrawer?: () => void;
  onComposerPaste?: (selectionStart: number, selectionEnd: number) => void;
  onComposerCut?: (selectionStart: number, selectionEnd: number) => void;
  onComposerCopy?: (selectionStart: number, selectionEnd: number) => void;
  onComposerSelectAll?: () => void;
  onComposerClear?: () => void;
}

export function AssistantContextMenu(props: AssistantContextMenuProps) {
  const { locale, L, ctxMenu, ctxPos, ctxMenuRef, messages, streaming, busy } = props;
  if (!ctxMenu || typeof document === "undefined") return null;

  const vw = typeof window !== "undefined" ? window.innerWidth : 1440;
  const vh = typeof window !== "undefined" ? window.innerHeight : 900;
  const menuW = 212;
  const estH =
    ctxMenu.kind === "message"
      ? 210
      : ctxMenu.kind === "composer"
        ? 185
        : ctxMenu.kind === "proposal"
          ? 150
          : 140;
  const estLeft = Math.max(8, Math.min(ctxMenu.x, vw - menuW - 8));
  const estTop = Math.max(8, Math.min(ctxMenu.y, vh - estH - 8));
  const left = ctxPos && ctxPos.target === ctxMenu ? ctxPos.left : estLeft;
  const top = ctxPos && ctxPos.target === ctxMenu ? ctxPos.top : estTop;

  const runAction = (fn: () => void): void => {
    props.onDismiss();
    fn();
  };

  return createPortal(
    <div
      ref={ctxMenuRef}
      className="calcite-menu-content assistant-ctx-menu"
      data-testid="assistant-context-menu"
      data-context-kind={ctxMenu.kind}
      role="menu"
      style={{
        position: "fixed",
        left,
        top,
        width: menuW,
        maxHeight: "calc(100vh - 16px)",
        overflowY: "auto",
        zIndex: 270,
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {ctxMenu.kind === "message" && (
        <>
          <div className="calcite-menu-label">{ctxMenu.role === "user" ? L("用户消息", "User Message") : L("AI 回复", "AI Reply")}</div>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-copy-text" disabled={!ctxMenu.plainText} onClick={() => runAction(() => props.onCopy(ctxMenu.plainText, L("已复制", "Copied")))}>
            <span>{L("复制文本", "Copy Text")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-copy-md" disabled={!ctxMenu.markdown} onClick={() => runAction(() => props.onCopy(ctxMenu.markdown, L("已复制 Markdown", "Copied Markdown")))}>
            <span>{L("复制 Markdown", "Copy Markdown")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-quote" disabled={!ctxMenu.plainText && !ctxMenu.markdown} onClick={() => runAction(() => props.onQuote(ctxMenu.selectedText || ctxMenu.plainText || ctxMenu.markdown))}>
            <span>{L("引用到输入框", "Quote in Input")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-add-selection" disabled={!ctxMenu.plainText && !ctxMenu.markdown} onClick={() => runAction(() => props.onAddSelectionFromMessage(ctxMenu))}>
            <span>{L("选段加入会话", "Add Selection Card")}</span>
          </button>
          <div className="calcite-menu-sep" />
          {ctxMenu.role === "user" ? (
            <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-resend" disabled={streaming || busy || !ctxMenu.markdown.trim()} onClick={() => runAction(() => props.onResend(ctxMenu.markdown))}>
              <span>{L("重新发送", "Resend")}</span>
            </button>
          ) : (
            <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-followup" onClick={() => runAction(() => props.onFollowUp(ctxMenu.plainText || ctxMenu.markdown))}>
              <span>{L("基于此继续追问", "Follow up on this")}</span>
            </button>
          )}
        </>
      )}

      {ctxMenu.kind === "proposal" && (
        <>
          <div className="calcite-menu-label">{L("变更提案", "Change Proposal")}</div>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-copy-proposal" onClick={() => runAction(() => props.onCopy(formatProposalSummaryText(ctxMenu.proposal, locale), L("已复制提案摘要", "Copied proposal summary")))}>
            <span>{L("复制提案摘要", "Copy Proposal Summary")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-preview-proposal" onClick={() => runAction(() => props.onTogglePreview(ctxMenu.proposal, ctxMenu.messageId))}>
            <span>{ctxMenu.isPreviewing ? L("关闭画布预览", "Hide Diff Preview") : L("画布预览 Diff", "Preview Diff on Canvas")}</span>
          </button>
          {ctxMenu.canApply && (
            <>
              <div className="calcite-menu-sep" />
              <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-apply-proposal" onClick={() => runAction(() => props.onApplyProposal(ctxMenu.proposal))}>
                <span>{L("一键应用", "Apply Proposal")}</span>
              </button>
            </>
          )}
        </>
      )}

      {ctxMenu.kind === "composer" && (
        <>
          <div className="calcite-menu-label">{L("输入栏", "Composer")}</div>
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item ctx-btn"
            data-testid="assistant-ctx-paste"
            onClick={() => runAction(() => props.onComposerPaste?.(ctxMenu.selectionStart, ctxMenu.selectionEnd))}
          >
            <span>{L("粘贴", "Paste")}</span>
          </button>
          <div className="calcite-menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item ctx-btn"
            data-testid="assistant-ctx-cut"
            disabled={!ctxMenu.hasSelection}
            onClick={() => runAction(() => props.onComposerCut?.(ctxMenu.selectionStart, ctxMenu.selectionEnd))}
          >
            <span>{L("剪切", "Cut")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item ctx-btn"
            data-testid="assistant-ctx-copy-selection"
            disabled={!ctxMenu.hasSelection}
            onClick={() => runAction(() => props.onComposerCopy?.(ctxMenu.selectionStart, ctxMenu.selectionEnd))}
          >
            <span>{L("复制", "Copy")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="calcite-menu-item ctx-btn"
            data-testid="assistant-ctx-select-all"
            disabled={!ctxMenu.hasInput}
            onClick={() => runAction(() => props.onComposerSelectAll?.())}
          >
            <span>{L("全选", "Select All")}</span>
          </button>
          {(ctxMenu.hasInput || ctxMenu.hasPastedDocs) && (
            <>
              <div className="calcite-menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="calcite-menu-item ctx-btn"
                data-testid="assistant-ctx-clear"
                onClick={() => runAction(() => props.onComposerClear?.())}
              >
                <span>{L("清空输入", "Clear Input")}</span>
              </button>
            </>
          )}
        </>
      )}

      {ctxMenu.kind === "drawer" && (
        <>
          <div className="calcite-menu-label">{L("AI 助手", "AI Assistant")}</div>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-new-thread" onClick={() => runAction(props.onNewThread)}>
            <span>{L("新建对话", "New Thread")}</span>
          </button>
          <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-copy-all" disabled={messages.length === 0} onClick={() => runAction(() => props.onCopy(formatConversationTranscript(messages, locale), L("已复制当前对话全文", "Copied full transcript")))}>
            <span>{L("复制当前对话全文", "Copy Full Transcript")}</span>
          </button>
          {props.onCloseDrawer && (
            <>
              <div className="calcite-menu-sep" />
              <button type="button" role="menuitem" className="calcite-menu-item ctx-btn" data-testid="assistant-ctx-close-drawer" onClick={() => runAction(() => props.onCloseDrawer?.())}>
                <span>{L("关闭助手侧栏", "Close Assistant")}</span>
              </button>
            </>
          )}
        </>
      )}
    </div>,
    document.body,
  ) as unknown as ReactNode;
}
