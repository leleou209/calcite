/**
 * U06 assistant —— 滚动消息流、工具波次折叠、OpenUI 实时渲染、澄清卡、错误卡与草稿 Diff。
 *
 * 零硬编码 hex 颜色、零内联样式标签。
 */
import { memo, useMemo, useRef, type MouseEvent as ReactMouseEvent, type MutableRefObject, type RefObject } from "react";
import type { UiActionPayload } from "@calcite/openui";
import type { AssistantMessage } from "../../api/transport.ts";
import { HistorySelectionCards, RefCitationBar } from "../../components/annotations/MessageSelectionText.tsx";
import { AttachmentIcon, IconClose, IconLock, IconSpark, UiIcon } from "../../components/icons.tsx";
import { CalciteOpenUiRenderer } from "../../components/openui/CalciteOpenUiRenderer.tsx";
import { OpenUiMarkdownBlock } from "../../components/openui/OpenUiMarkdownBlock.tsx";
import type { LocaleId } from "../../lib/i18n.ts";
import type { CopilotProposal, Topology } from "../../types.ts";
import type { SelectionRef } from "../annotations/index.ts";
import { ShimmerText, ThinkingLoader } from "../../ui-kit/index.ts";
import {
  extractMessageMarkdown,
  formatAssistantToolName,
  humanizeAssistantError,
  localizeHumanizedAssistantError,
  QUICK_PROMPTS,
  type LiveTurn,
} from "./assistant-formatters.ts";
import { AssistantProposalCard } from "./AssistantProposalCard.tsx";
import { hasDraftProposalSnapshot } from "./useAssistantProposalActions.ts";
import {
  formatPastedDocSize,
  parsePastedDocumentsFromMessage,
} from "./pasted-document-logic.ts";
import {
  groupPartsIntoWaves,
  summarizeToolWave,
  type AssistantToolPart,
  type GroupedAssistantSegment,
} from "./proposal-wave-helpers.ts";

const GOV_TURN_STATE_BEGIN = "GOVERNANCE_TURN_STATE_BEGIN";
const GOV_TURN_STATE_END = "GOVERNANCE_TURN_STATE_END";
const GOV_TURN_PREFIX = "[治理回合";

export interface ParsedGovernanceTurnMessage {
  orderId: string | null;
  attempt: number | null;
  objective: string | null;
  displayPayload: string;
}

export function parseGovernanceTurnPrompt(content: string): ParsedGovernanceTurnMessage | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const hasStateMarker = trimmed.includes(GOV_TURN_STATE_BEGIN);
  const hasPrefix = trimmed.startsWith(GOV_TURN_PREFIX);
  if (!hasStateMarker && !hasPrefix) return null;

  let orderId: string | null = null;
  let attempt: number | null = null;
  let objective: string | null = null;
  let displayPayload = content;

  if (hasStateMarker) {
    const markerStart = content.indexOf(GOV_TURN_STATE_BEGIN);
    const startIdx = markerStart + GOV_TURN_STATE_BEGIN.length;
    const endIdx = content.indexOf(GOV_TURN_STATE_END, startIdx);
    const jsonSlice = (endIdx > startIdx ? content.slice(startIdx, endIdx) : content.slice(startIdx)).trim();
    if (jsonSlice) {
      try {
        const parsed = JSON.parse(jsonSlice) as Record<string, unknown>;
        const claim =
          parsed && typeof parsed.claim === "object" && parsed.claim !== null
            ? (parsed.claim as Record<string, unknown>)
            : null;
        if (claim) {
          if (typeof claim.orderId === "string" && claim.orderId.trim()) orderId = claim.orderId.trim();
          if (typeof claim.attempt === "number" && Number.isFinite(claim.attempt)) attempt = claim.attempt;
          if (typeof claim.objective === "string" && claim.objective.trim()) objective = claim.objective.trim();
        }
        const prettyJson = JSON.stringify(parsed, null, 2);
        const before = content.slice(0, startIdx).trimEnd();
        const after = endIdx > startIdx ? content.slice(endIdx) : "";
        displayPayload = `${before}\n${prettyJson}${after ? `\n${after}` : ""}`;
      } catch {
        displayPayload = content;
      }
    }
  }

  if (!orderId) {
    const match = content.match(/正在处理根任务\s+([^\s（(）)]+)/);
    if (match?.[1]) orderId = match[1].trim();
  }
  if (attempt === null) {
    const match = content.match(/第\s*(\d+)\s*次尝试/);
    if (match?.[1]) attempt = Number(match[1]);
  }

  return { orderId, attempt, objective, displayPayload };
}

export interface AssistantMessageListProps {
  locale: LocaleId;
  L: (zh: string, en: string) => string;
  scrollRef: RefObject<HTMLDivElement>;
  atBottom: boolean;
  onScroll: () => void;
  onScrollToBottom: () => void;
  graphId: string | null;
  threadId: string | null;
  topology: Topology | null;
  currentVersion?: number;
  hasActiveGraph: boolean;
  messages: AssistantMessage[];
  live: LiveTurn;
  busy: boolean;
  highlightedMessageId: string | null;
  staleProposalIds: Set<string>;
  previewingProposalId: string | null;
  applied: { graphId: string; proposalId: string; fromVersion: number; version: number; minor?: boolean } | null;
  lastFailedPrompt: string;
  draftDiff: { field: string; before: string; after: string; rationale?: string } | null;
  draftPreview: { added: string[]; removed: string[] } | null;
  onSend: (raw?: string) => void;
  onRetryFailed: () => void;
  onOpenSettings: () => void;
  onOpenUiAction: (payload: UiActionPayload) => void;
  onApplyProposal: (proposal: CopilotProposal) => void;
  onTogglePreview: (proposal: CopilotProposal, fallbackId?: string) => void;
  onUndoProposal: (proposalId: string | undefined, appliedInfo: { version: number; fromVersion?: number; minor?: boolean }) => void;
  onMessageMouseUp: (event: ReactMouseEvent<HTMLElement>, message: AssistantMessage) => void;
  onMessageContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    role: "user" | "assistant",
    markdown: string,
    messageId: string,
    roundItems?: ReadonlyArray<{ ordinal: number }>,
  ) => void;
  onProposalContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    proposal: CopilotProposal,
    messageId: string,
    isPreviewing: boolean,
    canApply: boolean,
  ) => void;
  onInspectSnapshot: (state: {
    items: SelectionRef[];
    activeItemId?: string;
    compareMode?: boolean;
    historySource?: { graphId: string; threadId: string; messageId: string };
  }) => void;
  onRequoteItem: (item: SelectionRef, historySource?: { graphId: string; threadId: string; messageId: string }) => void;
  onApplyDraft: () => void;
  onCloseDraft: () => void;
  onCopy?: (text: string, toastMessage?: string) => void;
  resolveAttachmentThumb?: (uri: string) => string | null;
  onPreviewImage?: (src: string, name: string) => void;
  onOpenSecretVault?: () => void;
}

interface RowCallbacks {
  L: (zh: string, en: string) => string;
  onSend: (raw?: string) => void;
  onOpenUiAction: (payload: UiActionPayload) => void;
  onApplyProposal: (proposal: CopilotProposal) => void;
  onTogglePreview: (proposal: CopilotProposal, fallbackId?: string) => void;
  onUndoProposal: (proposalId: string | undefined, appliedInfo: { version: number; fromVersion?: number; minor?: boolean }) => void;
  onMessageMouseUp: AssistantMessageListProps["onMessageMouseUp"];
  onMessageContextMenu: AssistantMessageListProps["onMessageContextMenu"];
  onProposalContextMenu: AssistantMessageListProps["onProposalContextMenu"];
  onInspectSnapshot: AssistantMessageListProps["onInspectSnapshot"];
  onRequoteItem: AssistantMessageListProps["onRequoteItem"];
  onCopy?: (text: string, toastMessage?: string) => void;
  resolveAttachmentThumb?: (uri: string) => string | null;
  onPreviewImage?: (src: string, name: string) => void;
  onOpenSecretVault?: () => void;
}

function renderAssistantSegment(
  seg: GroupedAssistantSegment,
  locale: LocaleId,
  L: (zh: string, en: string) => string,
  onOpenUiAction: (payload: UiActionPayload) => void,
  isLive = false,
) {
  if (seg.type === "thinking") {
    return (
      <details className="assistant-thinking" key={seg.id} open={isLive}>
        <summary>{L("思考过程", "Thinking")}</summary>
        <p>{seg.text}</p>
      </details>
    );
  }
  if (seg.type === "ui") {
    return (
      <div className="assistant-openui-part" key={seg.id} style={{ margin: "6px 0" }}>
        <CalciteOpenUiRenderer
          artifact={seg.artifact}
          mode="interactive"
          streaming={isLive}
          onAction={onOpenUiAction}
          testId="assistant-openui-card"
        />
      </div>
    );
  }
  if (seg.type === "text") {
    return (
      <div className="assistant-markdown" key={seg.id}>
        <OpenUiMarkdownBlock text={seg.text} streaming={isLive} onAction={onOpenUiAction} />
      </div>
    );
  }
  const { summary, tools } = seg;
  const durationText =
    summary.totalDurationMs >= 1000
      ? `${(summary.totalDurationMs / 1000).toFixed(1)}s`
      : summary.totalDurationMs > 0
        ? `${Math.round(summary.totalDurationMs)}ms`
        : "";
  const activeRunLabel = summary.runningTool
    ? L(`正在${formatAssistantToolName(summary.runningTool.tool)}… · `, `Running ${formatAssistantToolName(summary.runningTool.tool)}… · `)
    : "";
  return (
    <details key={seg.id} className="assistant-tool-wave" data-testid="assistant-tool-wave">
      <summary className="assistant-tool-wave-summary">
        <UiIcon name={summary.runningTool ? "activity" : summary.buckets.edit > 0 ? "edit" : "search"} size={11} />
        <span className="assistant-tool-wave-text" title={locale === "en-US" ? summary.summaryEn : summary.summaryZh}>
          {summary.runningTool ? <ShimmerText duration={1.8}>{activeRunLabel}</ShimmerText> : activeRunLabel}
          {locale === "en-US" ? summary.summaryEn : summary.summaryZh}
        </span>
        {summary.errorCount > 0 && (
          <span className="assistant-tool-wave-err">
            {L(`${summary.errorCount} 失败`, `${summary.errorCount} err`)}
          </span>
        )}
        <span className="assistant-tool-wave-meta">
          {L(`${summary.totalTools} 次`, `${summary.totalTools}`)}
          {durationText ? ` · ${durationText}` : ""}
        </span>
        <UiIcon name="chevron-down" size={10} />
      </summary>
      <div className="assistant-tool-wave-list">
        {tools.map((part) => {
          const isToolRunning = isLive && part.startedAt !== undefined && part.endedAt === undefined && !part.isError;
          return (
            <details key={part.callId} className={`tool-call ${part.isError ? "err" : ""}${isToolRunning ? " running" : ""}`}>
              <summary>
                <b title={part.tool}>{formatAssistantToolName(part.tool)}</b>
                <span>{isToolRunning ? <ShimmerText duration={1.8}>{part.summary || L("执行中…", "Running…")}</ShimmerText> : part.summary}</span>
              </summary>
              {part.detail ? <pre className="tool-detail">{part.detail}</pre> : null}
            </details>
          );
        })}
      </div>
    </details>
  );
}

interface AssistantMessageRowProps {
  message: AssistantMessage;
  roundUserMessage: AssistantMessage | undefined;
  isHighlighted: boolean;
  locale: LocaleId;
  graphId: string | null;
  threadId: string | null;
  topology: Topology | null;
  currentVersion?: number;
  staleProposalIds?: Set<string>;
  previewingProposalId: string | null;
  busy: boolean;
  canUndoDraft: boolean;
  callbacksRef: MutableRefObject<RowCallbacks>;
}

const EMPTY_STALE_IDS = new Set<string>();

const AssistantMessageRow = memo(function AssistantMessageRow(rowProps: AssistantMessageRowProps) {
  const {
    message, roundUserMessage, isHighlighted, locale, graphId, threadId,
    topology, currentVersion, staleProposalIds, previewingProposalId, busy, canUndoDraft, callbacksRef,
  } = rowProps;
  const cb = callbacksRef.current;
  const L = cb.L;

  const govTurn = useMemo(
    () => (message.role === "user" ? parseGovernanceTurnPrompt(message.content) : null),
    [message.role, message.content],
  );
  const parsedPasted = useMemo(
    () => (message.role === "user" && !govTurn ? parsePastedDocumentsFromMessage(message.content) : null),
    [message.role, message.content, govTurn],
  );
  const groupedSegments = useMemo(
    () => (message.role !== "user" && message.parts && message.parts.length > 0 ? groupPartsIntoWaves(message.parts) : null),
    [message.role, message.parts],
  );
  const legacyWaveSummary = useMemo(() => {
    if (message.role === "user" || groupedSegments || !message.toolCalls || message.toolCalls.length === 0) return null;
    const legacyParts: AssistantToolPart[] = message.toolCalls.map((tc) => ({
      type: "tool", callId: tc.callId, tool: tc.tool, summary: tc.summary ?? "", isError: tc.isError, startedAt: tc.startedAt, endedAt: tc.finishedAt,
    }));
    return summarizeToolWave(legacyParts);
  }, [message.role, message.toolCalls, groupedSegments]);

  if (message.role === "user") {
    if (govTurn) {
      const titleText = govTurn.orderId
        ? L(`治理回合 · 订单 ${govTurn.orderId}`, `Governance Turn · ${govTurn.orderId}`)
        : L("治理系统回合", "Governance System Turn");
      return (
        <details
          className="assistant-gov-turn-row"
          data-message-id={message.id}
          data-testid="assistant-gov-turn-pill"
          style={isHighlighted ? { outline: "2px solid var(--accent-solid)", outlineOffset: 2 } : undefined}
          onContextMenu={(event) => callbacksRef.current.onMessageContextMenu(event, "user", message.content, message.id)}
        >
          <summary className="assistant-gov-turn-summary">
            <UiIcon name="layers" size={12} />
            <span className="assistant-gov-turn-title" title={govTurn.objective ? `${titleText} — ${govTurn.objective}` : titleText}>
              {titleText}
            </span>
            <span className="assistant-gov-turn-cue">{L("展开详情", "Details")}</span>
            <UiIcon name="chevron-down" size={10} className="assistant-gov-turn-chevron" />
          </summary>
          <div className="assistant-gov-turn-body">
            <pre className="assistant-gov-turn-pre">{govTurn.displayPayload}</pre>
          </div>
        </details>
      );
    }
    return (
      <article
        className="msg msg-user"
        data-message-id={message.id}
        style={isHighlighted ? { outline: "2px solid var(--accent-solid)", outlineOffset: 2 } : undefined}
        onMouseUp={(event) => callbacksRef.current.onMessageMouseUp(event, message)}
        onContextMenu={(event) => callbacksRef.current.onMessageContextMenu(event, "user", message.content, message.id)}
      >
        {message.selection && message.selection.items.length > 0 && (
          <HistorySelectionCards
            selection={message.selection}
            visionDelivery={message.visionDelivery}
            onInspect={(item) =>
              callbacksRef.current.onInspectSnapshot({
                items: message.selection!.items,
                activeItemId: item.id,
                historySource: graphId && threadId ? { graphId, threadId, messageId: message.id } : undefined,
              })
            }
            onCompare={() =>
              callbacksRef.current.onInspectSnapshot({
                items: message.selection!.items,
                compareMode: true,
                historySource: graphId && threadId ? { graphId, threadId, messageId: message.id } : undefined,
              })
            }
            onRequote={(item) =>
              callbacksRef.current.onRequoteItem(item, graphId && threadId ? { graphId, threadId, messageId: message.id } : undefined)
            }
          />
        )}
        {!parsedPasted || parsedPasted.docs.length === 0 ? (
          <div>{message.content}</div>
        ) : (
          <>
            {parsedPasted.userText && <div>{parsedPasted.userText}</div>}
            <div className="assistant-msg-pasted-docs" data-testid="assistant-msg-pasted-docs">
              {parsedPasted.docs.map((doc) => (
                <details key={doc.id} className="assistant-pasted-doc-card" data-testid="assistant-msg-pasted-doc-card">
                  <summary className="assistant-pasted-doc-card-summary">
                    <UiIcon
                      name={doc.kind === "code" ? "code" : doc.kind === "json" ? "braces" : doc.kind === "log" ? "terminal" : "file-text"}
                      size={12}
                    />
                    <span className="assistant-pasted-doc-card-title" title={`${doc.title} (${doc.filename})`}>
                      {doc.title}
                    </span>
                    <span className="assistant-pasted-doc-card-meta mono">
                      {L(`${doc.lineCount} 行`, `${doc.lineCount}L`)} · {formatPastedDocSize(doc.byteSize)}
                    </span>
                    <UiIcon name="chevron-down" size={10} className="assistant-pasted-doc-card-chevron" />
                  </summary>
                  <div className="assistant-pasted-doc-card-body">
                    <div className="assistant-pasted-doc-card-toolbar">
                      <span className="mono">{doc.filename}</span>
                      {cb.onCopy && (
                        <button
                          type="button"
                          className="btn tiny"
                          onClick={(event) => {
                            event.stopPropagation();
                            callbacksRef.current.onCopy?.(doc.content, L("已复制文档全文", "Copied document text"));
                          }}
                        >
                          <UiIcon name="copy" size={10} /> {L("复制全文", "Copy")}
                        </button>
                      )}
                    </div>
                    <pre className="assistant-pasted-doc-card-pre">{doc.content}</pre>
                  </div>
                </details>
              ))}
            </div>
          </>
        )}
        {message.attachments && message.attachments.length > 0 && (
          <div className="assistant-msg-attachments">
            {message.attachments.map((att) => {
              const thumbSrc = cb.resolveAttachmentThumb?.(att.uri) ?? null;
              return thumbSrc ? (
                <button
                  key={att.uri}
                  type="button"
                  className="assistant-msg-att-thumb-btn"
                  title={att.name || att.uri}
                  onClick={() => callbacksRef.current.onPreviewImage?.(thumbSrc, att.name || att.uri)}
                >
                  <img src={thumbSrc} alt={att.name || att.uri} className="assistant-msg-att-thumb" />
                  <span className="assistant-msg-att-thumb-label">{att.name}</span>
                </button>
              ) : (
                <span key={att.uri} className="assistant-msg-att-pill" title={att.uri}>
                  <AttachmentIcon kind="image" size={11} /> {att.name}
                </span>
              );
            })}
          </div>
        )}
        {message.capturedSecrets && message.capturedSecrets.length > 0 && (
          <div className="assistant-captured-secrets" data-testid="assistant-captured-secrets">
            {message.capturedSecrets.map((sec) => (
              <button
                key={sec.id}
                type="button"
                className="assistant-captured-secret-chip"
                title={L("点击打开全局密钥库管理该密钥", "Open Global Secret Vault")}
                onClick={() => callbacksRef.current.onOpenSecretVault?.()}
              >
                <IconLock size={11} />
                <span>
                  {sec.created
                    ? L(`已自动标注并加密存入密钥库 · ${sec.name}`, `Auto-stored in Secret Vault · ${sec.name}`)
                    : L(`已匹配全局密钥库 · ${sec.name}`, `Matched in Secret Vault · ${sec.name}`)}
                </span>
                <span className="assistant-captured-secret-mask mono">{sec.maskedValue}</span>
                {sec.tags.length > 0 && (
                  <span className="assistant-captured-secret-tags">
                    {sec.tags.slice(0, 3).map((t) => `#${t}`).join(" ")}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </article>
    );
  }

  const roundItems = roundUserMessage?.selection?.items ?? [];
  const roundHistorySource =
    roundUserMessage && graphId && threadId ? { graphId, threadId, messageId: roundUserMessage.id } : undefined;

  return (
    <article
      className="msg msg-assistant"
      data-message-id={message.id}
      style={isHighlighted ? { outline: "2px solid var(--accent-solid)", outlineOffset: 2 } : undefined}
      onMouseUp={(event) => callbacksRef.current.onMessageMouseUp(event, message)}
      onContextMenu={(event) => callbacksRef.current.onMessageContextMenu(event, "assistant", extractMessageMarkdown(message), message.id, roundItems)}
    >
      <div className="msg-meta">
        <span className="ai-avatar"><IconSpark size={12} /></span>
        <b>{L("AI 助手", "AI Assistant")}</b>
        <span className="mono">{new Date(message.createdAt).toLocaleTimeString(locale === "en-US" ? "en-US" : "zh-CN", { hour: "2-digit", minute: "2-digit" })}</span>
      </div>
      {groupedSegments ? (
        groupedSegments.map((seg) => renderAssistantSegment(seg, locale, L, (p) => callbacksRef.current.onOpenUiAction(p), false))
      ) : (
        <>
          {message.thinking && (
            <details className="assistant-thinking">
              <summary>{L("思考过程 · 点击展开", "Thinking · Expand")}</summary>
              <p>{message.thinking}</p>
            </details>
          )}
          <div className="assistant-markdown">
            <OpenUiMarkdownBlock text={message.content} onAction={(p) => callbacksRef.current.onOpenUiAction(p)} />
          </div>
          {legacyWaveSummary && message.toolCalls && (
            <details className="assistant-tool-wave" data-testid="assistant-tool-wave">
              <summary className="assistant-tool-wave-summary">
                <UiIcon name="search" size={11} />
                <span className="assistant-tool-wave-text">
                  {locale === "en-US" ? legacyWaveSummary.summaryEn : legacyWaveSummary.summaryZh}
                </span>
                <span className="assistant-tool-wave-meta">
                  {L(`${message.toolCalls.length} 次`, `${message.toolCalls.length}`)}
                </span>
                <UiIcon name="chevron-down" size={10} />
              </summary>
              <div className="assistant-tool-wave-list">
                {message.toolCalls.map((tool) => (
                  <details key={tool.callId} className={`tool-call ${tool.isError ? "err" : ""}`}>
                    <summary>
                      <b title={tool.tool}>{formatAssistantToolName(tool.tool)}</b>
                      {tool.summary && <span>{tool.summary}</span>}
                    </summary>
                  </details>
                ))}
              </div>
            </details>
          )}
        </>
      )}
      {roundItems.length > 0 && (
        <RefCitationBar
          text={extractMessageMarkdown(message)}
          items={roundItems}
          onClickRef={(item) =>
            callbacksRef.current.onInspectSnapshot({ items: roundItems, activeItemId: item.id, historySource: roundHistorySource })
          }
        />
      )}
      {message.clarification && (
        <div className="clarify-card">
          <p>{message.clarification.question}</p>
          <div className="clarify-options">
            {message.clarification.options.map((option) => (
              <button key={option} type="button" className="q-chip" onClick={() => callbacksRef.current.onSend(option)}>{option}</button>
            ))}
          </div>
        </div>
      )}
      {message.proposal && (
        <AssistantProposalCard
          key={message.proposal.id || message.id}
          locale={locale}
          L={L}
          proposal={message.proposal}
          messageId={message.id}
          appliedInfo={message.proposalApplied}
          canUndoDraft={canUndoDraft}
          topology={topology}
          currentVersion={currentVersion}
          staleProposalIds={staleProposalIds ?? EMPTY_STALE_IDS}
          previewingProposalId={previewingProposalId}
          busy={busy}
          onApply={(p) => callbacksRef.current.onApplyProposal(p)}
          onTogglePreview={(p, fb) => callbacksRef.current.onTogglePreview(p, fb)}
          onUndo={(id, info) => callbacksRef.current.onUndoProposal(id, info)}
          onFixErrors={(raw) => callbacksRef.current.onSend(raw)}
          onContextMenu={(ev, p, mid, prev, canApp) => callbacksRef.current.onProposalContextMenu(ev, p, mid, prev, canApp)}
        />
      )}
    </article>
  );
});

export function AssistantMessageList(props: AssistantMessageListProps) {
  const { locale, L, messages, live, graphId, threadId, topology, busy, applied, highlightedMessageId } = props;
  const liveProposal = live.proposal;
  const latestCallbacks: RowCallbacks = {
    L, onSend: props.onSend, onOpenUiAction: props.onOpenUiAction, onApplyProposal: props.onApplyProposal,
    onTogglePreview: props.onTogglePreview, onUndoProposal: props.onUndoProposal,
    onMessageMouseUp: props.onMessageMouseUp, onMessageContextMenu: props.onMessageContextMenu,
    onProposalContextMenu: props.onProposalContextMenu, onInspectSnapshot: props.onInspectSnapshot,
    onRequoteItem: props.onRequoteItem, onCopy: props.onCopy,
    resolveAttachmentThumb: props.resolveAttachmentThumb, onPreviewImage: props.onPreviewImage,
    onOpenSecretVault: props.onOpenSecretVault,
  };
  const callbacksRef = useRef<RowCallbacks>(latestCallbacks);
  callbacksRef.current = latestCallbacks;

  return (
    <>
      <div className={`assistant-messages${!props.atBottom ? " has-scroll-btn" : ""}`} ref={props.scrollRef} onScroll={props.onScroll}>
        {messages.map((message, idx) => {
          const roundUserMessage = message.role !== "user" && idx > 0 && messages[idx - 1]?.role === "user" ? messages[idx - 1] : undefined;
          const hasProp = Boolean(message.proposal);
          const propCanUndoDraft = hasProp
            ? hasDraftProposalSnapshot(graphId, message.proposal?.id) ||
              Boolean(applied?.minor && applied.proposalId === (message.proposal?.id ?? ""))
            : false;
          return (
            <AssistantMessageRow
              key={message.id} message={message} roundUserMessage={roundUserMessage}
              isHighlighted={highlightedMessageId === message.id} locale={locale} graphId={graphId} threadId={threadId}
              topology={hasProp ? topology : null} currentVersion={hasProp ? props.currentVersion : undefined}
              staleProposalIds={hasProp ? props.staleProposalIds : undefined}
              previewingProposalId={hasProp ? props.previewingProposalId : null}
              busy={hasProp ? busy : false} canUndoDraft={propCanUndoDraft} callbacksRef={callbacksRef}
            />
          );
        })}

        {live.streaming && (() => {
          const activeLiveTool = [...(live.parts ?? [])]
            .reverse()
            .find((part): part is AssistantToolPart => part.type === "tool" && part.startedAt !== undefined && part.endedAt === undefined);
          const thinkingLocale: "zh-CN" | "en-US" = locale === "en-US" ? "en-US" : "zh-CN";
          const livePhases = activeLiveTool
            ? [
                L(
                  `正在${formatAssistantToolName(activeLiveTool.tool)}…`,
                  `Running ${formatAssistantToolName(activeLiveTool.tool)}…`,
                ),
              ]
            : live.content
              ? [L("正在撰写回复…", "Writing response…"), L("整理结构中…", "Structuring reply…")]
              : live.thinking
                ? [L("深度思考中…", "Thinking deeply…"), L("分析上下文…", "Analyzing context…")]
                : [
                    L("思考中…", "Thinking…"),
                    L("检索上下文…", "Reading context…"),
                    L("整理方案…", "Planning…"),
                    L("生成回复…", "Writing response…"),
                  ];
          return (
          <article className="msg msg-assistant streaming">
            <div className="msg-meta">
              <span className="ai-avatar live"><IconSpark size={12} /></span>
              <b>{L("AI 助手", "AI Assistant")}</b>
              <span className="stream-badge">
                <ThinkingLoader
                  size="sm"
                  variant="pill"
                  locale={thinkingLocale}
                  phases={livePhases}
                  phase={activeLiveTool ? 0 : undefined}
                  loop={!activeLiveTool}
                />
              </span>
            </div>
            {live.parts && live.parts.length > 0 ? (
              groupPartsIntoWaves(live.parts).map((seg) => renderAssistantSegment(seg, locale, L, props.onOpenUiAction, true))
            ) : (
              <>
                {live.thinking && (
                  <details className="assistant-thinking" open>
                    <summary>{L("思考过程", "Thinking")}</summary>
                    <p>{live.thinking}</p>
                  </details>
                )}
                {live.content && (
                  <div className="assistant-markdown">
                    <OpenUiMarkdownBlock text={live.content} streaming onAction={props.onOpenUiAction} />
                  </div>
                )}
              </>
            )}
            {live.clarification && (
              <div className="clarify-card">
                <p>{live.clarification.question}</p>
                <div className="clarify-options">
                  {live.clarification.options.map((option) => (
                    <button key={option} type="button" className="q-chip" onClick={() => props.onSend(option)}>{option}</button>
                  ))}
                </div>
              </div>
            )}
            {liveProposal && (
              <AssistantProposalCard
                key={liveProposal.id || "live"} locale={locale} L={L} proposal={liveProposal} messageId="live"
                appliedInfo={applied && applied.proposalId === (liveProposal.id ?? "") ? { version: applied.version, fromVersion: applied.fromVersion, ...(applied.minor ? { minor: true } : {}) } : undefined}
                canUndoDraft={hasDraftProposalSnapshot(graphId, liveProposal.id) || Boolean(applied?.minor && applied.proposalId === (liveProposal.id ?? ""))}
                topology={topology} currentVersion={props.currentVersion} staleProposalIds={props.staleProposalIds}
                previewingProposalId={props.previewingProposalId} busy={busy}
                onApply={props.onApplyProposal} onTogglePreview={props.onTogglePreview} onUndo={props.onUndoProposal}
                onFixErrors={props.onSend} onContextMenu={props.onProposalContextMenu}
              />
            )}
          </article>
          );
        })()}

        {live.error && (() => {
          const humanized = localizeHumanizedAssistantError(humanizeAssistantError(live.error, live.domainCode), locale);
          return (
            <div className="assistant-error" data-testid="assistant-error-callout" role="alert">
              <b>{humanized.title}</b>
              <p>{humanized.detail}</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                <button
                  type="button"
                  className="btn tiny"
                  data-testid="assistant-error-retry-btn"
                  disabled={busy || live.streaming || !props.lastFailedPrompt}
                  onClick={props.onRetryFailed}
                >
                  {L("重试发送", "Retry")}
                </button>
                {humanized.suggestSettings && (
                  <button
                    type="button"
                    className="btn tiny primary"
                    data-testid="assistant-error-settings-btn"
                    onClick={props.onOpenSettings}
                  >
                    {L("前往配置模型 →", "Configure Models →")}
                  </button>
                )}
              </div>
              <details style={{ marginTop: 6, fontSize: 11, color: "var(--muted)" }}>
                <summary style={{ cursor: "pointer" }}>{locale === "en-US" ? "Technical Details" : "技术详情"}</summary>
                <pre style={{ margin: "4px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 11 }}>
                  {live.error}
                </pre>
              </details>
            </div>
          );
        })()}

        {messages.length === 0 && !live.streaming && (
          <div className="assistant-empty">
            <IconSpark size={22} />
            <b>{L("有什么可以帮你？", "How can I help?")}</b>
            <p>{L("我可以分析运行、解释质检打回原因，或在确认后直接修改画布。", "I can diagnose runs, explain rejections, or propose and apply graph edits with your approval.")}</p>
            <div className="quick-chips">
              {props.hasActiveGraph && QUICK_PROMPTS.map((item) => (
                <button key={item.label} type="button" className="q-chip" onClick={() => props.onSend(L(item.prompt, item.promptEn))}>
                  <UiIcon name={item.icon as "search" | "zap" | "layout" | "flask"} size={11} /> {L(item.label, item.labelEn)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {!props.atBottom && (
        <button
          type="button"
          className="btn tiny to-bottom"
          data-testid="assistant-to-bottom-btn"
          style={{ padding: "4px 10px", fontSize: 11.5, lineHeight: 1.2 }}
          onClick={props.onScrollToBottom}
        >
          <UiIcon name="chevron-down" size={10} /> {L("回到底部", "Scroll to bottom")}
        </button>
      )}

      {props.draftDiff && props.draftPreview && (
        <section className="assistant-draft-diff">
          <header>
            <b>{L("AI 草稿 Diff", "AI Draft Diff")}</b>
            <span className="mono">+{props.draftPreview.added.length} / −{props.draftPreview.removed.length}</span>
            <button type="button" className="icon-btn lite" onClick={props.onCloseDraft} aria-label={L("关闭草稿预览", "Close draft preview")}>
              <IconClose size={13} />
            </button>
          </header>
          {props.draftDiff.rationale && <p className="hint">{props.draftDiff.rationale}</p>}
          <pre>
            {props.draftPreview.removed.map((line, index) => (
              <span key={`del-${index}`} className="diff-line del">− {line || " "}</span>
            ))}
            {props.draftPreview.added.map((line, index) => (
              <span key={`add-${index}`} className="diff-line add">+ {line || " "}</span>
            ))}
          </pre>
          <div className="row-actions">
            <button type="button" className="btn tiny primary" onClick={props.onApplyDraft}>{L("采纳草稿", "Apply Draft")}</button>
            <button type="button" className="btn tiny ghost" onClick={props.onCloseDraft}>{L("放弃", "Discard")}</button>
          </div>
        </section>
      )}
    </>
  );
}
